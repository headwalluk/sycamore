/**
 * Component versions: strictly `MAJOR.MINOR.PATCH`, compared numerically.
 * The hub uses the same rule; no pre-release or build suffixes.
 */

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function isValidVersion(version: string): boolean {
  return VERSION_PATTERN.test(version);
}

/** Negative when `a` is lower than `b`, zero when equal, positive when higher. */
export function compareVersions(a: string, b: string): number {
  const partsA = parseVersion(a);
  const partsB = parseVersion(b);
  for (let i = 0; i < partsA.length; i++) {
    const difference = partsA[i] - partsB[i];
    if (difference !== 0) return difference;
  }
  return 0;
}

function parseVersion(version: string): [number, number, number] {
  const match = VERSION_PATTERN.exec(version);
  if (!match) {
    throw new Error(`"${version}" is not a version: use MAJOR.MINOR.PATCH, such as 1.2.0`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}
