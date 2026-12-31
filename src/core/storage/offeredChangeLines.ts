import type { TaskDelivery } from "./taskRecords";

/** A host retarget can change the count without changing the offered head. */
export function offeredChangeLines(
  delivery: TaskDelivery | null | undefined,
  head = delivery?.headSha,
): TaskDelivery["changeLines"] {
  const lines = delivery?.changeLines;
  return lines &&
    (head === undefined || lines.head === head) &&
    lines.targetBranch === delivery?.prBase
    ? lines
    : undefined;
}
