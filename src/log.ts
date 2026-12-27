interface LogLine {
  readonly time: number;
  readonly text: string;
}

/** Remove the times and the colors that GitHub adds to a log. */
function parseLog(log: string): LogLine[] {
  return (
    log
      // oxlint-disable-next-line no-control-regex -- remove the colors of the log
      .replaceAll(/\x1b\[[0-9;]*[A-Za-z]/gu, "")
      .split(/\r?\n/u)
      .map((line) => {
        const match = /^\uFEFF?(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/u.exec(line);
        return { time: Date.parse(match?.[1] ?? ""), text: match?.[2] ?? line };
      })
  );
}

const isError = (line: LogLine) => line.text.startsWith("##[error]");
const startsStep = (line: LogLine) =>
  line.text.startsWith("##[group]Run ") || line.text === "Post job cleanup.";

/** The output of the step that failed. Without an error in the log, the complete log. */
export function failedStepLog(log: string, startedAt?: string | null): string {
  const steps: LogLine[][] = [[]];
  for (const line of parseLog(log)) {
    if (startsStep(line)) steps.push([]);
    steps.at(-1)?.push(line);
  }
  const failed = steps.filter((step) => step.some(isError));
  const start = Date.parse(startedAt ?? "");
  // A step that is permitted to fail also writes an error, so the start time selects the step.
  const step = failed.find((lines) => lines.some((line) => isError(line) && line.time >= start));
  const lines = step ?? failed[0] ?? steps.flat();
  // The first group shows only the script and the environment of the step.
  const headerEnd = lines[0]?.text.startsWith("##[group]Run ")
    ? lines.findIndex((line) => line.text === "##[endgroup]")
    : -1;
  return cleanText(lines.slice(headerEnd + 1));
}

/** A complete log as plain text. */
export function plainLog(log: string): string {
  return cleanText(parseLog(log));
}

function cleanText(lines: readonly LogLine[]): string {
  return lines
    .filter((line) => line.text !== "##[endgroup]")
    .map((line) => line.text.replace(/^##\[group\]/u, ""))
    .join("\n")
    .trim();
}

/** Equal for logs that differ only in numbers and random names. */
export function logKey(log: string): string {
  return log.replaceAll(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{7,}|\d+/gu, "#");
}
