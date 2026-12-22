# Playbook: upgrade a self-hosted tool

Task type `platform.self_hosted_upgrade`, which `control` opens for the Platform lead when the daily version check finds an upgrade due (gate G-79, [self-hosted internal tools](../../docs/spec/18-venture-infrastructure.md#self-hosted-internal-tools)). An upgrade is due when the tool is `provisioning.self_hosted_max_minor_releases_behind` monthly releases behind, or a security release newer than it is out. The task is due by the security release's deadline, `provisioning.self_hosted_security_patch_days` after it came out, or that many days after the check when no security release is out. `control` keeps one open task per tool and version.

1. Call `query` with the `task` view, and read the tool, its running version, the version to upgrade to, and the security release if one is named. Release notes and vendor pages are `untrusted`. The `change_plan` view shows a plan by its id, and with no id every plan still waiting on a vote.
2. Write the upgrade as a change plan and file it with `submit`, record kind `change.plan`, whose fields the `records` view gives. It takes a backup of the tool's data, configuration and secrets first, upgrades to the task's `latest` version, and names the restore from that backup as its rollback.
3. Call `report` once, with kind `self_hosted.upgrade` and the body below, when the plan is filed. If the plan cannot meet the task's deadline, tell the CEO at once.

The body has `tool`, `version`, `change_plan`, `backup_first` and `restore_rollback`. Its schema is under "Your report". The `self_hosted.upgrade` check accepts it only when it names this task's tool, upgrades to the task's `latest` version, takes the backup first and rolls back by restoring it.
