/**
 * Special Leave types: a café-defined list (seeded with the two defaults below) that a
 * special-leave request must point at. Retiring a type sets active = false, so old requests
 * keep their label but no new request can pick it. Every read and write is scoped by cafe_id.
 */
import { sql } from '@/lib/db';
import { ValidationError } from '@/lib/validators';
import type { BalanceClient } from '@/lib/leaveBalance';

export const DEFAULT_SPECIAL_LEAVE_TYPES = ['Compassionate', 'Hospitalisation'] as const;

export interface SpecialLeaveType {
  id: string;
  name: string;
  active: boolean;
  created_at: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** The type name an owner typed: trimmed, 1 to 60 characters. */
export function parseSpecialLeaveTypeName(input: unknown): string {
  if (typeof input !== 'string') throw new ValidationError('name is required');
  const name = input.trim();
  if (name.length === 0) throw new ValidationError('name is required');
  if (name.length > 60) throw new ValidationError('name must be 60 characters or fewer');
  return name;
}

/** Gives a new café its default types. Call it inside the transaction that creates the café. */
export async function seedDefaultSpecialLeaveTypes(tx: BalanceClient, cafeId: string): Promise<void> {
  for (const name of DEFAULT_SPECIAL_LEAVE_TYPES) {
    await tx.query(`INSERT INTO special_leave_types (cafe_id, name) VALUES ($1, $2)`, [cafeId, name]);
  }
}

/** The café's types, oldest first. Retired ones are included only when asked for. */
export async function listSpecialLeaveTypes(cafeId: string, includeRetired: boolean) {
  return includeRetired
    ? sql<SpecialLeaveType>`
        SELECT id, name, active, created_at FROM special_leave_types
         WHERE cafe_id = ${cafeId} ORDER BY created_at ASC, name ASC`
    : sql<SpecialLeaveType>`
        SELECT id, name, active, created_at FROM special_leave_types
         WHERE cafe_id = ${cafeId} AND active ORDER BY created_at ASC, name ASC`;
}

/** One type of this café, or undefined when the id does not exist or belongs to another café. */
export async function findSpecialLeaveType(tx: BalanceClient, cafeId: string, id: string) {
  const { rows } = await tx.query<SpecialLeaveType>(
    `SELECT id, name, active, created_at FROM special_leave_types WHERE id = $1 AND cafe_id = $2`,
    [id, cafeId],
  );
  return rows[0];
}
