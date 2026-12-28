// Closed failure vocabulary shared by the DNR compiler, rule model and rule manager.
export type DnrCompileErrorCode =
  | 'policy_invalid'
  | 'dataset_invalid'
  | 'canary_host_reserved'
  | 'unsupported_resource_type'
  | 'redirect_base_missing'
  | 'rule_id_conflict'
  | 'rule_id_exhausted'
  | 'dnr_capacity_exceeded'
  | 'rule_invalid';

export class DnrCompileError extends Error {
  readonly code: DnrCompileErrorCode;

  constructor(code: DnrCompileErrorCode) {
    super(`dnr compile failed: ${code}`);
    this.name = 'DnrCompileError';
    this.code = code;
  }
}
