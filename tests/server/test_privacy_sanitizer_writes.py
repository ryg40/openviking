# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import json
from dataclasses import replace

import pytest

from openviking.privacy.reference import build_privacy_field_reference
from openviking.privacy.service import ensure_credential_revision_file
from openviking.server.config import UserSettingsPatch
from openviking.server.identity import RequestContext, Role
from openviking.server.user_config import patch_user_config
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError
from openviking_cli.session.user_id import UserIdentifier


@pytest.fixture(autouse=True)
async def enabled_privacy(service):
    ctx = RequestContext(user=service.user, role=Role.USER)
    await patch_user_config(
        service.viking_fs, ctx, UserSettingsPatch.model_validate({"privacy": {"mode": "auto"}})
    )


async def test_ordinary_writes_and_reads_follow_matching_scope(service):
    ctx = RequestContext(user=service.user, role=Role.USER)
    secret = "registered-custom-value"
    await service.privacy_configs.upsert(ctx, "credential", "external-system", {"key": secret})
    await service.privacy_configs.upsert(ctx, "skill", "legacy", {"path": "viking://agent/skills"})
    uri = "viking://resources/privacy-sanitized.md"
    original = f"Shared skill directory: viking://agent/skills\ncredential={secret}"
    await service.fs.write(uri, original, ctx=ctx, wait=True)
    assert await service.fs.read_visible(uri, ctx=ctx) == original

    await patch_user_config(
        service.viking_fs,
        ctx,
        UserSettingsPatch.model_validate({"privacy": {"mode": "auto_strict"}}),
    )
    reference = build_privacy_field_reference(
        ctx.user.user_id, "credential", "external-system", "key"
    )
    # Appending must protect the final value even when it spans both writes.
    await service.fs.write(uri, original[:-10], mode="replace", ctx=ctx, wait=True)
    await service.fs.write(uri, secret[-10:], mode="append", ctx=ctx, wait=True)
    expected = original.replace(secret, reference)
    assert await service.viking_fs.read_file(uri, ctx=ctx) == expected
    assert await service.fs.read_visible(uri, ctx=ctx) == expected
    assert await service.fs.read(uri, ctx=ctx) == expected


async def test_user_wide_writes_and_visible_reads_exclude_session_values(service):
    ctx = RequestContext(user=service.user, role=Role.USER)
    await patch_user_config(
        service.viking_fs, ctx, UserSettingsPatch.model_validate({"privacy": {"mode": "auto_strict"}})
    )
    session_value = "invented-session-phrase"
    credential_value = "invented-managed-value"
    await service.privacy_configs.upsert(ctx, "session", "source", {"AbCd1234": session_value})
    await service.privacy_configs.upsert(ctx, "credential", "demo", {"key": credential_value})
    reference = build_privacy_field_reference(ctx.user.user_id, "credential", "demo", "key")
    content = f"{session_value} {credential_value}"
    expected = f"{session_value} {reference}"

    uri = "viking://resources/privacy-scope.md"
    await service.fs.write(uri, content, ctx=ctx, wait=False)
    assert await service.viking_fs.read_file(uri, ctx=ctx) == expected

    legacy_uri = "viking://resources/legacy-privacy-scope.md"
    await service.viking_fs.write_file(legacy_uri, content.encode("utf-8"), ctx=ctx)
    assert await service.fs.read_visible(legacy_uri, ctx=ctx) == expected


async def test_service_components_share_one_privacy_sanitizer(service):
    assert service.privacy_sanitizer is not None
    assert service.fs._privacy_sanitizer is service.privacy_sanitizer
    assert service._skill_processor._privacy_sanitizer is service.privacy_sanitizer
    assert service._resource_processor._privacy_sanitizer is service.privacy_sanitizer


async def test_global_write_masks_shared_directory_summaries_in_auto_strict(service):
    ctx = RequestContext(user=service.user, role=Role.GLOBAL)
    settings = UserSettingsPatch.model_validate({"privacy": {"mode": "auto_strict"}})
    await patch_user_config(service.viking_fs, ctx, settings)
    secret = "Fake summary for testing."  # Emitted by the service fixture's VLM.
    await service.privacy_configs.upsert(ctx, "credential", "deployment", {"key": secret})

    parent = "viking://resources/team/deployment"
    reference = build_privacy_field_reference(ctx.user.user_id, "credential", "deployment", "key")
    background = replace(ctx, bypass_acl=True)
    assert await service.fs.make_visible(parent, secret, background) == reference
    matcher = await service.privacy_sanitizer.prepare_matcher(background)
    assert [match.reference for match in matcher(secret)] == [reference]
    assert background.bypass_acl

    await service.fs.write(f"{parent}/guide.md", "Deployment steps.", ctx, mode="create", wait=True)
    await service.resources.wait_processed()

    for name in (".abstract.md", ".overview.md"):
        stored = await service.viking_fs.read_file(f"{parent}/{name}", ctx=ctx)
        assert reference in stored
        assert secret not in stored


async def test_skill_preserves_metadata_and_protects_body_through_add_update_and_read(
    service, client, monkeypatch
):
    from openviking.core.skill_loader import SkillLoader
    from openviking.storage.abstract_overview import parse_abstract_overview

    monkeypatch.delenv("OPENVIKING_SKILL_PRIVACY_EXTRACTION_METHOD", raising=False)
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    await patch_user_config(
        service.viking_fs, ctx, UserSettingsPatch.model_validate({"privacy": {"mode": "auto"}})
    )
    prefix = "sk-ant-api03-aB3dE5gH7jK9mN2pQ4sT"
    secret = prefix + "-v2"
    description = f"metadata managed-secret and {secret}"
    await service.privacy_configs.upsert(ctx, "credential", "managed", {"key": "managed-secret"})

    await service.privacy_configs.upsert(ctx, "credential", "prefix", {"key": prefix})
    for verb, label in [("post", "initial"), ("put", "updated")]:
        response = await getattr(client, verb)(
            "/api/v1/skills" + ("/metadata-skill" if verb == "put" else ""),
            json={
                "data": SkillLoader.to_skill_md(
                    {
                        "name": "metadata-skill",
                        "description": description,
                        "content": f'{label}🙂 managed-secret\napi_key="{secret}"',
                    }
                ),
                "wait": True,
            },
        )
        assert response.status_code == 200, response.text
        root = f"viking://user/{ctx.user.user_id}/skills/metadata-skill"
        for raw in [False, True]:
            shown = await client.get(
                "/api/v1/content/read", params={"uri": root + "/SKILL.md", "raw": raw}
            )
            assert shown.status_code == 200, shown.text
            skill = SkillLoader.parse(shown.json()["result"])
            assert skill["description"] == description
            assert (secret in skill["content"]) == raw
        stored = SkillLoader.parse(await service.viking_fs.read_file(root + "/SKILL.md", ctx=ctx))
        assert stored["description"] == description
        assert "managed-secret" not in stored["content"] and secret not in stored["content"]
        abstract = parse_abstract_overview(
            await service.viking_fs.read_file(root + "/.abstract.md", ctx=ctx)
        )
        assert description in abstract.body
        current = await service.privacy_configs.get_current(ctx, "skill", "metadata-skill")
        assert list(current.values.values()) == [secret]
        assert current.version == 1
        # Rotating a registered prefix must not change the distinct, longer credential.
        await service.privacy_configs.patch_values(
            ctx, "credential", "prefix", {"key": "rotated-prefix"}
        )
        assert secret in await service.fs.read(root + "/SKILL.md", ctx=ctx)


async def test_ambiguous_credential_does_not_rewrite_ordinary_content(service, monkeypatch):
    from openviking.privacy.scan import scan_privacy_content

    monkeypatch.setenv("OPENVIKING_PRIVACY_AMBIGUOUS_STRICT", "1")
    ctx = RequestContext(user=service.user, role=Role.USER)
    duplicate = "same-registered-value"
    for target in ("first", "second"):
        await service.privacy_configs.upsert(ctx, "credential", target, {"key": duplicate})
    uri = "viking://resources/ambiguous.md"
    await service.fs.write(uri, duplicate, ctx=ctx, wait=True)
    await patch_user_config(
        service.viking_fs,
        ctx,
        UserSettingsPatch.model_validate({"privacy": {"mode": "auto_strict"}}),
    )
    with pytest.raises(InvalidArgumentError, match="mapped to multiple fields"):
        await service.fs.read_visible(uri, ctx=ctx)
    with pytest.raises(InvalidArgumentError, match="mapped to multiple fields"):
        await service.fs.write(uri, duplicate + " updated", ctx=ctx, wait=True)
    with pytest.raises(InvalidArgumentError, match="mapped to multiple fields") as exc_info:
        await scan_privacy_content(
            service=service, ctx=ctx, sanitizer=service.privacy_sanitizer, uri=uri, fix=True
        )
    assert len(exc_info.value.details["candidate_references"][0]) == 2
    assert duplicate not in str(exc_info.value.details)
    assert await service.viking_fs.read_file(uri, ctx=ctx) == duplicate


async def test_sanitizer_uses_only_the_writing_users_privacy_catalog(service):
    owner = RequestContext(user=service.user, role=Role.USER)
    other = RequestContext(
        user=UserIdentifier(owner.account_id, "other-writer"),
        role=Role.USER,
    )
    owner_secret = "owner-only-registered-value"
    await service.initialize_user_directories(other)
    await patch_user_config(
        service.viking_fs,
        other,
        UserSettingsPatch.model_validate({"privacy": {"mode": "auto_strict"}}),
    )
    await service.privacy_configs.upsert(
        owner,
        "credential",
        "owner-service",
        {"key": owner_secret},
        updated_by=owner.user.user_id,
    )

    uri = "viking://user/other-writer/sessions/catalog-scope/tool-results/read/output.txt"
    await service.viking_fs.write_file(uri, owner_secret, ctx=other)
    assert await service.viking_fs.read_file(uri, ctx=other) == owner_secret


async def test_visible_read_sanitizes_legacy_session_content(service):
    ctx = RequestContext(user=service.user, role=Role.USER)
    secret = 'quote"secret\\path\n下一行'
    await service.privacy_configs.upsert(ctx, "credential", "legacy-service", {"key": secret})
    uri = f"viking://user/{ctx.user.user_id}/sessions/legacy/tool-results/read/output.json"
    original = {secret: secret, "items": [42, False, None]}
    source = json.dumps(original, ensure_ascii=False)
    await service.viking_fs.write_file_bytes(uri, source.encode("utf-8"), ctx=ctx)
    reference = build_privacy_field_reference(
        ctx.user.user_id, "credential", "legacy-service", "key"
    )
    protected = {secret: reference, "items": [42, False, None]}
    assert json.loads(await service.fs.read_visible(uri, ctx=ctx)) == protected
    assert await service.viking_fs.read_file(uri, ctx=ctx) == source

    await service.viking_fs.write_file(uri, source, ctx=ctx)
    assert json.loads(await service.viking_fs.read_file(uri, ctx=ctx)) == protected
    rotated = 'rotated"key\\path\n下一行🙂'
    await service.privacy_configs.patch_values(
        ctx, "credential", "legacy-service", {"key": rotated}
    )
    assert json.loads(await service.fs.read(uri, ctx=ctx)) == {**original, secret: rotated}


async def test_resource_import_follows_matching_scope(service, tmp_path):
    ctx = RequestContext(user=service.user, role=Role.USER)
    await patch_user_config(
        service.viking_fs,
        ctx,
        UserSettingsPatch.model_validate({"privacy": {"mode": "auto_strict"}}),
    )
    secret = "resource-import-registered-value"
    await service.privacy_configs.upsert(
        ctx,
        "credential",
        "import-service",
        {"custom": secret},
        updated_by=ctx.user.user_id,
    )
    source = tmp_path / "privacy-resource.md"
    source.write_text(f"# Imported\n\ncredential={secret}\n", encoding="utf-8")

    result = await service.resources.add_resource(
        path=str(source),
        ctx=ctx,
        wait=True,
    )
    assert result["status"] == "success"
    root_uri = result["root_uri"]
    stat = await service.viking_fs.stat(root_uri, ctx=ctx, skip_count=True)
    uris = [root_uri]
    if stat.get("isDir"):
        uris = [
            entry["uri"]
            for entry in await service.viking_fs.tree(
                root_uri,
                output="original",
                show_all_hidden=True,
                node_limit=None,
                level_limit=None,
                ctx=ctx,
            )
            if not entry.get("isDir") and not entry["name"].startswith(".")
        ]
    stored = "\n".join([await service.viking_fs.read_file(uri, ctx=ctx) for uri in uris])
    expected = source.read_text(encoding="utf-8").strip()
    expected = expected.replace(
        secret,
        build_privacy_field_reference(ctx.user.user_id, "credential", "import-service", "custom"),
    )
    assert secret not in stored
    assert expected in stored


def _cap_exact_lock_timeout(agfs, monkeypatch, cap_secs: float = 0.2) -> None:
    acquire_exact = agfs.pathlock_acquire_exact

    async def fast_acquire_exact(path, timeout_secs=0.0, owner_lease_ref=None):
        return await acquire_exact(
            path, timeout_secs=min(timeout_secs, cap_secs), owner_lease_ref=owner_lease_ref
        )

    monkeypatch.setattr(agfs, "pathlock_acquire_exact", fast_acquire_exact)


async def _assert_no_revision_file(service, ctx: RequestContext) -> None:
    uri = service.privacy_configs._credential_revision_uri(ctx)
    with pytest.raises((NotFoundError, FileNotFoundError)):
        await service.viking_fs.read_file_bytes(uri, ctx=ctx)


@pytest.mark.parametrize("borrowed", [False, True])
async def test_writes_under_a_user_tree_lease_do_not_wait_for_a_revision(
    service, monkeypatch, borrowed
):
    # A fresh user resolves to implicit auto_strict, so each text write runs the matcher.
    ctx = RequestContext(
        user=UserIdentifier(service.user.account_id, f"leased-writer-{int(borrowed)}"),
        role=Role.USER,
    )
    agfs = service.viking_fs._async_agfs
    _cap_exact_lock_timeout(agfs, monkeypatch)
    user_root = f"viking://user/{ctx.user.user_id}"
    lease = await agfs.pathlock_acquire_tree(service.viking_fs._uri_to_path(user_root, ctx=ctx))
    try:
        lease_ref = await agfs.pathlock_as_borrowed(lease) if borrowed else lease
        uri = f"{user_root}/memories/note.md"
        await service.viking_fs.write_file(uri, "hello", ctx=ctx, lease_ref=lease_ref)
        await service.viking_fs.append_file(uri, " world", ctx=ctx, lease_ref=lease_ref)
        await _assert_no_revision_file(service, ctx)
    finally:
        await agfs.pathlock_release(lease)

    assert await service.viking_fs.read_file(uri, ctx=ctx) == "hello world"


async def test_initial_credential_revision_is_per_user_and_writes_nothing(service):
    privacy = service.privacy_configs
    alice = RequestContext(user=UserIdentifier(service.user.account_id, "rev-a"), role=Role.USER)
    bob = RequestContext(user=UserIdentifier(service.user.account_id, "rev-b"), role=Role.USER)
    initial = await privacy.credential_revision(alice)
    assert initial == await privacy.credential_revision(alice)
    assert initial != await privacy.credential_revision(bob)
    await _assert_no_revision_file(service, alice)

    await privacy.upsert(alice, "credential", "svc", {"token": "initial-rev-secret"})
    persisted = await privacy.credential_revision(alice)
    assert persisted != initial
    raw = await service.viking_fs.read_file_bytes(
        privacy._credential_revision_uri(alice), ctx=alice
    )
    assert json.loads(raw.decode("utf-8"))["revision"] == persisted


async def test_user_setup_gives_each_life_of_a_user_a_fresh_revision(service):
    privacy = service.privacy_configs
    user = UserIdentifier(service.user.account_id, "rev-life")
    ctx = RequestContext(user=user, role=Role.USER)
    initial = await privacy.credential_revision(ctx)
    await service.initialize_user_directories(ctx)
    first = await privacy.credential_revision(ctx)
    assert first != initial
    await service.initialize_user_directories(ctx)
    assert await privacy.credential_revision(ctx) == first

    # Identity deletion removes the user tree; the same id set up again is a new user.
    root_ctx = RequestContext(user=user, role=Role.ROOT)
    await service.viking_fs.rm(f"viking://user/{user.user_id}", recursive=True, ctx=root_ctx)
    await service.initialize_user_directories(ctx)
    assert await privacy.credential_revision(ctx) not in {initial, first}


async def test_setup_after_recreation_does_not_use_the_former_users_matcher(service):
    privacy = service.privacy_configs
    sanitizer = service.viking_fs._privacy_sanitizer
    user = UserIdentifier(service.user.account_id, "rev-summary")
    ctx = RequestContext(user=user, role=Role.USER)
    root_ctx = RequestContext(user=user, role=Role.ROOT)
    user_root = f"viking://user/{user.user_id}"
    phrase = "persistent data storage"
    await service.initialize_user_directories(ctx)
    await privacy.upsert(ctx, "credential", "svc", {"token": phrase})
    # A user set up by an older version has values but no revision file, and a
    # server started after the upgrade has no matcher of that user yet.
    await service.viking_fs.rm(privacy._credential_revision_uri(ctx), ctx=root_ctx)
    sanitizer._cache.clear()
    warm = await sanitizer.sanitize_for_write(phrase, ctx=ctx, uri=f"{user_root}/memories/a.md")
    assert phrase not in warm

    await service.viking_fs.rm(user_root, recursive=True, ctx=root_ctx)
    await service.initialize_user_directories(ctx)

    # The preset user root overview names the same phrase; the new user has no values.
    raw = await service.viking_fs.read_file_bytes(f"{user_root}/.overview.md", ctx=ctx)
    overview = raw.decode("utf-8")
    assert phrase in overview.lower()
    assert "ov_privacy" not in overview


async def test_setup_without_a_lease_creates_one_revision(service):
    ctx = RequestContext(user=UserIdentifier(service.user.account_id, "rev-race"), role=Role.USER)
    created = await asyncio.gather(
        *(ensure_credential_revision_file(service.viking_fs, ctx) for _ in range(4))
    )
    assert sorted(created) == [False, False, False, True]
