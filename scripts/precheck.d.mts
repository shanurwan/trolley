export function stripComments(
  source: string,
  opts?: { stripStrings?: boolean },
): string;

export function checkRepository(rootDir?: string): {
  failures: string[];
  depsChecked: number;
  filesScanned: number;
};

export function checkUnifiedDiff(
  diffText: string,
  opts?: {
    maxAddedLines?: number;
    maxFiles?: number;
    allowLargePr?: boolean;
    allowTestDeletion?: boolean;
    filePairs?: ReadonlyMap<string, { base?: string; head?: string }>;
  },
): {
  failures: string[];
  stats: {
    changedFiles: number;
    nonLockChangedFiles: number;
    addedNonLockLines: number;
    touchesSrc: boolean;
    addsTestLines: boolean;
  };
};
