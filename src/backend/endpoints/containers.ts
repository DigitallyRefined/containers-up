import { job as jobDb } from '@/backend/db/job';
import type { Host } from '@/backend/db/schema/host';
import type { JobWithLogs } from '@/backend/db/schema/job';
import { getTraefikUrl } from '@/backend/utils';
import {
  getComposeFolder,
  getRelativeComposeFiles,
  getRelativeComposeFolder,
  normalizeComposeFolder,
  parseComposeConfigFiles,
} from '@/backend/utils/compose';
import { createDockerExec } from '@/backend/utils/docker';
import { getIcon } from '@/backend/utils/icon';
import { mainLogger } from '@/backend/utils/logger';

export type SortOptions = 'updates' | 'uptime' | 'name';

const event = 'containers';
const logger = mainLogger.child({ event });
const dockerExec = createDockerExec(logger);

type ComposeService = {
  Id: string;
  Name: string;
  Image: string;
  State: {
    Status: string;
    StartedAt?: string;
    Health?: {
      Status?: string;
    };
  };
  Config: {
    Image: string;
    Labels: Record<string, string>;
  };
  urls?: string[];
};

type ComposedContainerGroup = {
  services: ComposeService[];
  jobs: JobWithLogs[];
  composeFolder: string;
  composeFiles: string[];
  relativeFolder: string;
};

const getUnusedDockerImages = async (containers: { Image: string }[], images: { ID: string }[]) => {
  const usedImageIds = new Set(containers.map((container) => container.Image));
  return images.filter((img) => !usedImageIds.has(img.ID));
};

const getGroupedContainersRunning = async (context: string, sort: SortOptions) => {
  const containers = await dockerExec.listContainers(context);
  if (sort === 'name') containers.sort((a, b) => a.Name.localeCompare(b.Name));

  const composedContainers = containers.filter(
    (container) =>
      container.Config.Labels &&
      Object.hasOwn(container.Config.Labels, 'com.docker.compose.project.config_files')
  );

  const composedIds = new Set(composedContainers.map((container) => container.Id));
  const nonComposedContainers = containers.filter((container) => !composedIds.has(container.Id));

  return { containers, composedContainers, nonComposedContainers };
};

const enrichJobsWithComposeFile = (
  jobs: JobWithLogs[],
  composedContainers: Record<string, ComposedContainerGroup>
) => {
  return jobs.map((job) => {
    // Jobs at the root of the working folder are stored with an empty folder.
    const jobFolder = job.folder || '/';
    const entry =
      Object.entries(composedContainers).find(([, group]) => group.relativeFolder === jobFolder) ??
      Object.entries(composedContainers).find(
        ([, group]) => group.relativeFolder !== '/' && jobFolder.endsWith(group.relativeFolder)
      );

    return {
      ...job,
      composeFile: entry?.[0],
      composeFiles: entry?.[1].composeFiles,
    };
  });
};

export const getContainers = async (selectedHost: Host, sort: SortOptions = 'updates') => {
  const [images, { containers, composedContainers, nonComposedContainers }] = await Promise.all([
    dockerExec.listImages(selectedHost.name),
    getGroupedContainersRunning(selectedHost.name, sort),
  ]);

  const workingFolder = normalizeComposeFolder(selectedHost.workingFolder);
  const composedContainersByComposeFileMap = new Map<string, ComposedContainerGroup>();
  const otherComposedContainersByComposeFileMap = new Map<string, ComposedContainerGroup>();

  for (const container of composedContainers) {
    getIcon(container.Config.Labels['com.docker.compose.service']);

    const labels = container.Config.Labels as Record<string, string>;
    const configFiles = parseComposeConfigFiles(labels['com.docker.compose.project.config_files']);
    const composeFolder =
      getComposeFolder({
        configFiles,
        workingDir: labels['com.docker.compose.project.working_dir'],
      }) ||
      workingFolder ||
      '[unmanaged]';
    const relativeFolder = getRelativeComposeFolder(composeFolder, workingFolder);
    const relativeComposeFiles = getRelativeComposeFiles(configFiles, workingFolder);
    const composeFileKey = relativeComposeFiles.join(',') || relativeFolder || '[unmanaged]';

    Object.keys(container.Config.Labels)
      .filter((key) => key.startsWith('traefik.http.routers.') && key.endsWith('.rule'))
      .forEach((ruleLabelKey) => {
        const ruleLabel = container.Config.Labels[ruleLabelKey];
        if (!ruleLabel) {
          return;
        }

        const tlsLabelKey = Object.keys(container.Config.Labels).find(
          (key) => key.startsWith('traefik.http.routers.') && key.endsWith('.tls')
        );
        const isTls = tlsLabelKey ? container.Config.Labels[tlsLabelKey] === 'true' : undefined;
        if (!container.urls) container.urls = [];
        container.urls.push(`http${isTls ? 's' : ''}://${getTraefikUrl(ruleLabel)}`);
      });

    const isInWorkingFolder =
      Boolean(workingFolder) &&
      (composeFolder === workingFolder || composeFolder.startsWith(`${workingFolder}/`));

    const mapToAddTo =
      isInWorkingFolder &&
      (!selectedHost.excludeFolders ||
        !new RegExp(selectedHost.excludeFolders).test(relativeFolder))
        ? composedContainersByComposeFileMap
        : otherComposedContainersByComposeFileMap;

    if (!mapToAddTo.has(composeFileKey)) {
      mapToAddTo.set(composeFileKey, {
        services: [],
        jobs: [],
        composeFolder,
        composeFiles: configFiles,
        relativeFolder,
      });
    }
    mapToAddTo.get(composeFileKey)?.services.push(container);
  }

  const composedContainersByComposeFileEntries = await Promise.all(
    Array.from(composedContainersByComposeFileMap.entries()).map(async ([composeFile, group]) => {
      const jobs = await jobDb.getJobsWithLogs(selectedHost.id, group.relativeFolder);
      return [composeFile, { ...group, jobs }] as const;
    })
  );

  if (sort === 'updates') {
    composedContainersByComposeFileEntries.sort((a, b) => {
      const aHasJobs = a[1].jobs && a[1].jobs.length > 0;
      const bHasJobs = b[1].jobs && b[1].jobs.length > 0;

      if (aHasJobs && bHasJobs) {
        const aUpdated = a[1].jobs[0]?.updated ?? 0;
        const bUpdated = b[1].jobs[0]?.updated ?? 0;
        return bUpdated > aUpdated ? 1 : -1; // Descending order (newest first)
      } else if (aHasJobs) {
        return -1; // a comes before b
      } else if (bHasJobs) {
        return 1; // b comes before a
      } else {
        return 0; // both have no jobs, keep order
      }
    });
  }

  if (sort === 'uptime') {
    composedContainersByComposeFileEntries.sort((a, b) => {
      const getLatestStartedAt = (entry: (typeof composedContainersByComposeFileEntries)[0]) => {
        if (!entry[1].services || entry[1].services.length === 0) return 0;
        return Math.max(
          ...entry[1].services.map((s) => {
            const state = s.State as { StartedAt?: string } | undefined;
            return state?.StartedAt ? new Date(state.StartedAt).getTime() : 0;
          })
        );
      };

      const aLatest = getLatestStartedAt(a);
      const bLatest = getLatestStartedAt(b);

      return bLatest - aLatest;
    });
  }

  if (sort === 'name') {
    composedContainersByComposeFileEntries.sort();
  }

  const composedContainersByComposeFile = Object.fromEntries(
    composedContainersByComposeFileEntries
  );

  return {
    composedContainers: composedContainersByComposeFile as Record<string, ComposedContainerGroup>,
    otherComposedContainers: Object.fromEntries(otherComposedContainersByComposeFileMap) as Record<
      string,
      ComposedContainerGroup
    >,
    separateContainers: nonComposedContainers,
    images,
    unusedDockerImages: await getUnusedDockerImages(containers, images),
    incompleteJobs: enrichJobsWithComposeFile(
      await jobDb.getIncompleteJobs(selectedHost.id),
      composedContainersByComposeFile
    ),
  };
};
