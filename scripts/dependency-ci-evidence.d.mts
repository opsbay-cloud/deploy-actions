export interface DependencyCiEvidence {
  schema: 1;
  repository: string;
  repository_id: number;
  number: number;
  head_sha: string;
  base_sha: string;
  merge_sha: string;
  merge_tree_sha: string;
  run_id: number;
  run_attempt: number;
}
export function evidence(event: unknown, env: Record<string, string | undefined>,
  git: (...args: string[]) => string): DependencyCiEvidence;
