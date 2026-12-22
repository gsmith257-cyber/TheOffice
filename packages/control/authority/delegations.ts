// Each role the owner delegates to, with what it may decide now and what still waits on the owner's signature
// (docs/spec/04-authority.md#what-the-owner-delegates). The console's Permissions page and the company's setup
// (packages/control/loop/setup.ts) read it, and both build the document the owner signs from it.
import type pg from "pg";
import { type Delegation, delegation, needs } from "../../core/authority/delegations.ts";
import { PERMISSION_KINDS, type PermissionKind, type RoleTitle } from "../../core/authority/kinds.ts";
import type { LegalEntityId, RoleId } from "../../core/ids.ts";

export type Decider = {
	role: RoleId;
	title: RoleTitle;
	skill: string | null;
	business: string | null;
	// In force, never signed, and taken back by the owner.
	held: PermissionKind[];
	waiting: PermissionKind[];
	withdrawn: PermissionKind[];
	versions: Partial<Record<PermissionKind, number>>;
};

// The roles of the entity's open ventures and of the company, less a retired worker, that decide something or hold a
// delegation.
export async function deciders(db: pg.Pool | pg.ClientBase, entity: LegalEntityId): Promise<Decider[]> {
	const rows = (
		await (db as pg.Pool).query(
			`select r.id, r.name, b.name as business, w.skill,
				coalesce((select jsonb_object_agg(d.kind, jsonb_build_object('version', d.version, 'revoked', d.revoked)) from (select distinct on (kind) kind, version, revoked from delegation where role = r.id order by kind, version desc) d), '{}') as signed
			from role r left join business b on b.id = r.business left join worker w on w.role = r.id
			where r.name <> 'owner' and (r.business is null or (b.entity = $1 and b.state <> 'financially_closed')) and w.state is distinct from 'retired'
			order by r.business is not null, b.name, r.id`,
			[entity],
		)
	).rows as { id: RoleId; name: RoleTitle; business: string | null; skill: string | null; signed: Partial<Record<PermissionKind, { version: number; revoked: boolean }>> }[];
	return rows.flatMap((r) => {
		// In the registry's order, so every role lists its permissions alike.
		const signed = PERMISSION_KINDS.flatMap((k) => (r.signed[k] ? [[k, r.signed[k]] as const] : []));
		const held = signed.filter(([, d]) => !d.revoked).map(([k]) => k);
		const withdrawn = signed.filter(([, d]) => d.revoked).map(([k]) => k);
		const waiting = needs(r.name, r.skill).filter((k) => !r.signed[k]);
		if (!signed.length && !waiting.length) return [];
		return [{ role: r.id, title: r.name, skill: r.skill, business: r.business, held, waiting, withdrawn, versions: Object.fromEntries(signed.map(([k, d]) => [k, d.version])) }];
	});
}

// The next version of each of a role's delegations named, granted or withdrawn.
export const nextOf = (entity: LegalEntityId, d: Decider, kinds: readonly PermissionKind[], revoked: boolean): Delegation[] =>
	kinds.map((kind) => delegation({ entity, role: d.role, kind, version: (d.versions[kind] ?? 0) + 1, revoked }));
