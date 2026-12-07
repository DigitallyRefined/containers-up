import path from 'node:path';

import type { Logger } from 'pino';

import { job as jobDb } from '@/backend/db/job';
import type { Host } from '@/backend/db/schema/host';
import { isComposeFilename } from '@/backend/utils';
import { normalizeComposeFolder } from '@/backend/utils/compose';
import { createDockerExec } from '@/backend/utils/docker';
import { createExec } from '@/backend/utils/exec';
import { squashUpdates } from '@/backend/utils/git';

const SQUASH_UPDATE_DELAY_MINUTES = Number.parseInt(
  process.env.SQUASH_UPDATE_DELAY_MINUTES || '15',
  10
);
const SQUASH_UPDATE_DELAY_MS = SQUASH_UPDATE_DELAY_MINUTES * 60 * 1000;
const squashUpdateTimers = new Map<number, ReturnType<typeof setTimeout>>();

const folderExcluded = (folder: string, excludeFolders: string | undefined): boolean => {
  if (!excludeFolders || excludeFolders === 'null') return false;
  const regex = new RegExp(excludeFolders);
  return regex.test(folder);
};

export const pullRestartUpdatedContainers = async (
  folder: string | undefined,
  repoConfig: Host,
  logger: Logger
) => {
  const { id, workingFolder, excludeFolders, name, sshHost: host } = repoConfig;

  const exec = createExec(logger);
  const dockerExec = createDockerExec(logger);
  const sshRun = (cmd: string) => exec.sshRun(name, host, `cd ${workingFolder} && ${cmd}`);

  const restartComposeIfNotExcluded = async (composeFolder: string, composeFiles?: string[]) => {
    if (folderExcluded(composeFolder, excludeFolders)) {
      logger.info(`Compose folder excluded: ${composeFolder}`);
      return;
    }

    logger.info(
      `Restarting services in: ${composeFolder}${
        composeFiles?.length ? ` (${composeFiles.join(', ')})` : ''
      }`
    );

    await new Promise<void>((resolve) => {
      const response = dockerExec.restartCompose(
        name,
        host,
        composeFolder,
        true,
        composeFiles,
        (code, output) => {
          if (code !== 0) {
            logger.error(
              `Failed to restart services in ${composeFolder} (exit code ${code})${
                output ? `: ${output}` : ''
              }`
            );
          }
          resolve();
        }
      );

      // Drain the streamed output so it does not accumulate in memory.
      void response.text();
    });
  };

  const checkAndSquashUpdates = async () => {
    if (repoConfig.squashUpdates && (await jobDb.getIncompleteJobsWithPr(id)).length <= 1) {
      const existingTimer = squashUpdateTimers.get(id);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }

      logger.info(
        `Scheduling squash updates in ${SQUASH_UPDATE_DELAY_MINUTES} minutes for host ${name}`
      );

      const timer = setTimeout(() => {
        squashUpdateTimers.delete(id);
        void (async () => {
          try {
            await squashUpdates(sshRun, id, repoConfig.id);
          } catch (err) {
            logger.error({ err }, `Failed to squash update commits for host ${name}`);
          }
        })();
      }, SQUASH_UPDATE_DELAY_MS);

      squashUpdateTimers.set(id, timer);
    }
  };

  await sshRun(`git pull --prune`);

  // Compose projects can be made up of multiple config files (e.g. a base
  // compose file plus overrides in sub-directories). Restart the project with
  // the exact files Docker records in its labels, otherwise services from the
  // other config files are left on their old images.
  const composeProjects = await dockerExec.getComposeProjects(name);
  const findProjectForFile = (composeFile: string) =>
    composeProjects.find((project) => project.composeFiles.includes(composeFile));
  const findProjectForFolder = (composeFolder: string) =>
    composeProjects.find(
      (project) =>
        project.composeFolder === composeFolder ||
        project.composeFiles.some((file) => path.dirname(file) === composeFolder)
    );

  const restartProject = async (composeFolder: string, composeFiles?: string[]) => {
    const project =
      findProjectForFolder(composeFolder) ??
      (composeFiles?.length
        ? composeProjects.find(
            (candidate) => candidate.composeFiles.join(',') === composeFiles.join(',')
          )
        : undefined);

    await restartComposeIfNotExcluded(
      project?.composeFolder ?? composeFolder,
      project?.composeFiles ?? composeFiles
    );
  };

  let composeFolderExists = 'missing';
  let containerFolder = '';

  if (folder) {
    containerFolder = path.join(workingFolder ?? '', folder);
    const { stdout } = await sshRun(`test -d "${containerFolder}" && echo exists || echo missing`);
    composeFolderExists = stdout;
  }

  if (composeFolderExists === 'exists') {
    await restartProject(normalizeComposeFolder(containerFolder));
  } else {
    // Single compose file watch (via git diff)
    const { stdout: changedFilesStdout } = await sshRun(`git diff --name-only HEAD~1 HEAD`);
    const changedFiles = changedFilesStdout.split('\n').filter(Boolean);
    const changedComposeFiles = changedFiles.filter((file: string) => isComposeFilename(file));

    if (!changedComposeFiles.length) {
      logger.info('No compose YAML files have been changed');
      return;
    }

    // A multi-file compose project can have several changed compose files.
    // Restart it once, using all of its config files.
    const projectsToRestart = new Map<string, { folder: string; files?: string[] }>();
    for (const changedFile of changedComposeFiles) {
      const absoluteFile = path.join(workingFolder ?? '', changedFile);
      const project = findProjectForFile(absoluteFile);

      if (project) {
        projectsToRestart.set(`${project.composeFolder}|${project.composeFiles.join(',')}`, {
          folder: project.composeFolder,
          files: project.composeFiles,
        });
      } else {
        const composeFolder = path.dirname(absoluteFile);
        projectsToRestart.set(composeFolder, { folder: composeFolder });
      }
    }

    for (const { folder: composeFolder, files } of projectsToRestart.values()) {
      await restartComposeIfNotExcluded(composeFolder, files);
    }
  }
  await checkAndSquashUpdates();
};
