import path from 'node:path';

/**
 * Docker stores the files a compose project was started with as a
 * comma-separated list in the `com.docker.compose.project.config_files` label.
 */
export const parseComposeConfigFiles = (configFiles?: string | null): string[] =>
  (configFiles ?? '')
    .split(',')
    .map((file) => file.trim())
    .filter(Boolean);

export const normalizeComposeFolder = (folder?: string | null): string => {
  if (!folder) return '';
  return folder.replace(/\/+$/, '') || '/';
};

/**
 * Resolve the directory a compose project should be run from. Prefer Docker's
 * `project.working_dir` label, falling back to the directory of the first
 * compose file for older Docker versions/labels.
 */
export const getComposeFolder = ({
  configFiles,
  workingDir,
}: {
  configFiles?: string[];
  workingDir?: string | null;
}): string => {
  const normalizedWorkingDir = normalizeComposeFolder(workingDir);
  if (normalizedWorkingDir) return normalizedWorkingDir;

  const firstConfigFile = configFiles?.[0];
  return firstConfigFile ? path.dirname(firstConfigFile) : '';
};

export const getRelativeComposeFolder = (
  composeFolder?: string | null,
  workingFolder?: string | null
): string => {
  const base = normalizeComposeFolder(workingFolder);
  const folder = normalizeComposeFolder(composeFolder);

  if (!folder) return '/';
  if (!base) return folder;
  if (folder === base) return '/';
  if (folder.startsWith(`${base}/`)) return folder.slice(base.length);
  return folder;
};

export const getRelativeComposeFiles = (
  configFiles: string[],
  workingFolder?: string | null
): string[] => {
  const base = normalizeComposeFolder(workingFolder);
  if (!base || base === '/') return configFiles;

  return configFiles.map((file) =>
    file.startsWith(`${base}/`) ? file.slice(base.length + 1) : file
  );
};
