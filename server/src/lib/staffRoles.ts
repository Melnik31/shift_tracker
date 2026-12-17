// Server-side twin of client/src/lib/staffRoles.ts: an employee fits a Staff
// field only when one of their roles equals the field's label
// (case-insensitive). Used to enforce who may pick up an open spot, so the
// rule can't be bypassed by calling the API directly.
export function employeeFitsStaffField(employeeRoles: string[] | undefined | null, fieldLabel: string): boolean {
  const field = fieldLabel.trim().toLowerCase();
  return (employeeRoles ?? []).some((r) => r.trim().toLowerCase() === field);
}
