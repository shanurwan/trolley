export function checkRepository(rootDir?: string): {
  failures: string[];
  depsChecked: number;
  filesScanned: number;
};

export function checkUnifiedDiff(
  diffText: string,
  opts?: {
    maxAddedLines: number;
    maxFiles: number;
    allowLargePr: boolean;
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
