/** A site handoff is a draft. Only the local order form may start a shift. */
export function normalizeTask(input: string, site?: string) {
  let task = input.trim();
  if (task.startsWith("https://") || task.startsWith("http://")) {
    try {
      const url = new URL(task);
      if (!site || url.origin !== new URL(site).origin) return null;
      task = url.pathname.replace(
        /^\/([^/]+\/[^/]+)\/issues\/(\d+)\/?$/,
        "$1#$2",
      );
    } catch {
      return null;
    }
  }
  return /^[\w-][\w.-]*\/[\w-][\w.-]*#[1-9]\d*$/.test(task) ? task : null;
}

export function readDelegation(text: string, site?: string) {
  const d = JSON.parse(text);
  const points = d?.points;
  const validPoints = typeof points === "number" && Number.isInteger(points * 10) && points >= 0.1 && points <= 100;
  const validTokens = Number.isSafeInteger(d?.tokens) && d.tokens > 0;
  if (
    !d ||
    !site ||
    d.version !== 1 ||
    d.site !== new URL(site).origin ||
    typeof d.first !== "string" ||
    (d.first !== "" && !normalizeTask(d.first, site)) ||
    typeof d.say !== "string" ||
    d.say.length > 600 ||
    typeof d.repeat !== "boolean" ||
    !(
      (validTokens && points === undefined) ||
      (validPoints && d.tokens === undefined)
    )
  )
    throw new Error("Invalid delegation");
  return {
    first: d.first,
    say: d.say,
    repeat: d.repeat,
    tokens: validTokens ? String(d.tokens) : "",
    points: validPoints ? Number(points) : null,
  };
}
