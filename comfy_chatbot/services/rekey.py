"""Changing the login password: re-key the encrypted volumes, then commit."""

import logging

from comfy_chatbot import auth_store
from comfy_chatbot import config
from comfy_chatbot.crypto_key import derive_passphrase
from comfy_chatbot.services import auth_state, volumes

# Flask's app.logger is this logger: it is named after app.py's module.
log = logging.getLogger("comfy_chatbot.app")


def rekey_and_commit(current, new):
    """Re-key the encrypted volumes to the new password-derived passphrase, then commit
    the new login password. Returns (ok, error, recovery); ``recovery`` is the one-time
    recovery passphrase generated on the first migration, else None.

    Ordering is the safety contract (see the archive-rekeying ADR):

      1. header-backup every existing target volume
      2. add-key old->new on every target (add-key verifies the new key opens)
      3. (first migration only) add-key old->recovery on every target
      4. COMMIT: save_password_hash(new) + set the in-memory password
      5. remove-key old from every target (post-commit cleanup, best-effort)

    The login password (step 4) is persisted only after the new LUKS key is proven to
    open every volume, so "password changed" <=> "the new key unlocks the data" — you
    can never end up with a changed password that doesn't unlock, nor locked out of the
    data. A failure before step 4 commits nothing (the old password still logs in and
    still opens the volumes; a half-added keyslot is a harmless extra a retry reuses).
    A failure during step 5 causes no lockout and no data loss — the new password works
    everywhere; only a stale old keyslot lingers until a later re-key removes it. The
    header backup from step 1 is the rollback for the one irreversible step (luksAddKey
    edits the header)."""
    first_migration = not auth_store.password_is_set()
    new_pp = derive_passphrase(config.SECRET_KEY, new)
    recovery = auth_store.generate_recovery_passphrase() if first_migration else None

    def old_pp_for(target):
        # On the first migration each volume is still on its original bootstrap key
        # (SECRET_KEY, or OUTPUT_PASSWORD for the output volume). Thereafter every
        # volume is on the passphrase derived from the *current* login password.
        if first_migration:
            return auth_state.bootstrap_passphrase(target)
        return derive_passphrase(config.SECRET_KEY, current)

    # Only volumes whose backing file already exists can be re-keyed. A volume that
    # doesn't exist yet (e.g. the archive volume before the first archive) is created
    # later directly with effective_passphrase(), so it never needs migration.
    #
    # Existence MUST be checked via the agent, not Path(v).exists(): these are host
    # paths mounted by the agent, not into this container, so an in-container stat is
    # always False and would skip every volume (the historic re-key bug). Fail closed
    # — if the agent can't tell us, abort before committing so we never leave an
    # existing volume un-rekeyed and therefore unopenable with the new password.
    configured = [(v, t) for v, t in (
        (config.ARCHIVE_VOLUME, "archive"), (config.OUTPUT_VOLUME, "output")) if v]
    try:
        targets = [(v, t) for v, t in configured if volumes.volume_exists(v)]
    except RuntimeError as exc:
        return False, f"could not determine volume state: {exc}", None

    if not targets:
        try:
            auth_store.save_password_hash(new)
        except OSError as e:
            return False, f"Could not save password: {e}", None
        auth_store.set_session_password(new)
        return True, None, None

    with volumes.archive_lock:
        # One physical archive volume; refuse while the host has it mounted (via `m`).
        if volumes.host_mount_active():
            return False, volumes.HOST_MOUNT_BUSY, None

        # Steps 1-3: header-backup, add new key, add recovery key (first migration).
        try:
            for volume, target in targets:
                old_pp = old_pp_for(target)
                hb = volumes.agent_request({"action": "header-backup", "volume": volume})
                if not hb.get("ok"):
                    return False, f"header backup failed for the {target} volume: {hb.get('error')}", None
                ak = volumes.agent_request({"action": "add-key", "volume": volume,
                                            "password": old_pp, "new_password": new_pp})
                if not ak.get("ok"):
                    return False, f"could not add the new key to the {target} volume: {ak.get('error')}", None
                if first_migration:
                    rk = volumes.agent_request({"action": "add-key", "volume": volume,
                                                "password": old_pp, "new_password": recovery})
                    if not rk.get("ok"):
                        return False, f"could not add the recovery key to the {target} volume: {rk.get('error')}", None
        except RuntimeError as exc:
            return False, f"archive agent error during re-key: {exc}", None

        # Step 4: COMMIT — every volume's new key is proven to open (add-key verifies).
        try:
            auth_store.save_password_hash(new)
        except OSError as e:
            return False, f"Could not save password: {e}", None
        auth_store.set_session_password(new)

        # Step 5: post-commit cleanup — drop the old keyslot everywhere. Best-effort:
        # a failure here is a stale extra keyslot, never a lockout or data loss.
        for volume, target in targets:
            old_pp = old_pp_for(target)
            if old_pp == new_pp:
                continue
            try:
                rr = volumes.agent_request({"action": "remove-key", "volume": volume,
                                            "password": old_pp, "keep_password": new_pp})
                if not rr.get("ok"):
                    log.warning("re-key: could not remove old key from %s volume: %s",
                                       target, rr.get("error"))
            except RuntimeError as exc:
                log.warning("re-key: remove-key error on %s volume: %s", target, exc)

    return True, None, recovery
