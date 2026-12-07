import {
  Check,
  CloudDownload,
  GitPullRequest,
  GitPullRequestArrow,
  LogsIcon,
  RotateCcw,
} from 'lucide-react';
import { useEffect, useState } from 'react';

import { JobStatus, type JobWithLogs } from '@/backend/db/schema/job';
import { Logs } from '@/frontend/components/Container/Logs';
import { Button } from '@/frontend/components/ui/Button';
import { Card, CardContent } from '@/frontend/components/ui/Card';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/frontend/components/ui/Dialog';
import { Link } from '@/frontend/components/ui/Link';
import { StreamingDialog } from '@/frontend/components/ui/StreamingDialog';
import { Tooltip } from '@/frontend/components/ui/Tooltip';
import { useRestartJob, useUpdateJob } from '@/frontend/hooks/useApi';
import { getRelativeTime } from '@/frontend/lib/utils';

const SourceLink = ({
  source,
  url,
  status,
}: {
  source: string;
  url: string;
  status: JobStatus;
}) => {
  const isClosed = status === JobStatus.completed || status === JobStatus.closed;
  const Icon = isClosed ? GitPullRequest : GitPullRequestArrow;
  const iconColor = isClosed ? '#8250df' : '#1a7f37';
  if (url) {
    return (
      <Link href={url}>
        <Icon className="" color={iconColor} size={16} />
        {source}
      </Link>
    );
  }
  return (
    <span className="inline-flex items-center gap-1">
      <Icon color={iconColor} size={16} />
      {source}
    </span>
  );
};

export const Jobs = ({
  job,
  hostName,
  composeFolder,
  composeFiles,
  repoHost = '',
}: {
  job: JobWithLogs;
  hostName: string;
  composeFolder: string;
  composeFiles?: string[];
  repoHost?: string;
}) => {
  const [openJobId, setOpenJobId] = useState<number | null>(null);
  const restartJobMutation = useRestartJob();
  const updateJobMutation = useUpdateJob();

  useEffect(() => {
    if (job.id != null && job.title.includes('containers-up') && job.status === JobStatus.running) {
      updateJobMutation.mutate(job.id);
    }
  }, [job.id, job.status, job.title, updateJobMutation]);

  const getStatusColor = (status: JobStatus) => {
    switch (status) {
      case JobStatus.open:
        return 'bg-blue-100 text-blue-700 border-2 border-orange-300 font-bold';
      case JobStatus.queued:
      case JobStatus.running:
        return 'bg-yellow-100 text-yellow-800';
      case JobStatus.completed:
        return 'bg-green-100 text-green-800';
      case JobStatus.closed:
      case JobStatus.failed:
        return 'bg-red-100 text-red-800';
      default:
        return 'text-gray-800';
    }
  };

  const handleRestart = () => {
    if (job.id == null) return;
    restartJobMutation.mutate(job.id, {
      onSuccess: () => {
        window.showToast?.('Job restart requested!');
      },
      onError: (error) => {
        window.showToast?.(error.message || 'Failed to restart job');
      },
    });
  };

  let prUrl = '';
  const prUrlMatch = job.source?.match(/^([^/]+\/[^#]+)#(\d+)$/);
  if (prUrlMatch) {
    const [, repo, prId] = prUrlMatch;
    prUrl = repoHost.includes('github')
      ? `https://github.com/${repo}/pull/${prId}`
      : `${repoHost}/${repo}/pulls/${prId}`;
  }

  const renderTitleWithCode = (title: string) => {
    const parts = title.split(/`([^`]+)`/);
    let offset = 0;
    let isCode = false;
    return parts.map((part) => {
      const key = `${offset}:${part}`;
      offset += part.length;
      const renderAsCode = isCode;
      isCode = !isCode;
      return renderAsCode ? <code key={key}>{part}</code> : part;
    });
  };

  const isContainerUpdate = job.source.startsWith('container:');

  return (
    <Card key={job.id}>
      <CardContent className="p-2 sm:p-3 md:p-4 relative">
        {/* Status badge in top right, blended into border */}
        <span
          className={`absolute -top-2 -right-1 text-xs px-2 py-1 rounded-xl z-10 border border-gray-200 shadow-sm ${getStatusColor(
            job.status
          )}`}
          style={{ boxShadow: '0 1px 2px rgba(16,30,54,0.04)' }}
        >
          {JobStatus[job.status]}
        </span>
        <div className="my-2">
          <h5 className="font-medium text-sm text-center w-full break-all">
            {prUrl ? (
              <Link href={prUrl}>{renderTitleWithCode(job.title)}</Link>
            ) : (
              renderTitleWithCode(job.title)
            )}
          </h5>
        </div>
        {!isContainerUpdate && (
          <p className="text-xs  mb-2">
            PR: <SourceLink source={job.source} url={prUrl} status={job.status} />
          </p>
        )}
        <Tooltip content={job.updated}>
          <p className="text-xs ">{getRelativeTime(`${job.updated}Z`)}</p>
        </Tooltip>
        <div className="mt-3 w-full flex items-center justify-center gap-2">
          {isContainerUpdate && (
            <StreamingDialog
              url={`/api/host/${hostName}/compose`}
              method="PUT"
              body={{ composeFolder, composeFiles, pullFirst: true, job }}
              dialogTitle="Pull image & restart"
              tooltipText="Pull image & restart"
            >
              <Button variant="outline" size="sm" aria-label="Pull image & restart">
                <CloudDownload className="size-4" />
              </Button>
            </StreamingDialog>
          )}

          {job.logs.length > 0 && (
            <Dialog
              open={openJobId === job.id}
              onOpenChange={(open) => setOpenJobId(open ? (job.id ?? null) : null)}
            >
              <Tooltip content="View Logs">
                <DialogTrigger asChild>
                  <Button variant="outline" size="sm" aria-label="View Logs">
                    <LogsIcon className="size-4" />
                  </Button>
                </DialogTrigger>
              </Tooltip>
              <DialogContent className="w-full max-w-screen-lg max-h-[90vh]">
                <DialogHeader>
                  <DialogTitle>Logs for {job.title}</DialogTitle>
                </DialogHeader>
                <div className="space-y-2 max-h-[80vh] overflow-y-auto">
                  {job.logs.map((log, index) => (
                    <Logs key={log.id ?? index} log={log} />
                  ))}
                </div>
              </DialogContent>
            </Dialog>
          )}

          {!isContainerUpdate &&
            (repoHost.includes('github') ||
              (!repoHost.includes('github') && job.status !== JobStatus.open)) && (
              <Tooltip content="Restart Job">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={
                    repoHost.includes('github') && job.status === JobStatus.open
                      ? () => {
                          window.open(
                            `https://github.com/${job.source.split('/')[0]}/${
                              job.source.split('/')[1].split('#')[0]
                            }/settings/hooks`,
                            '_blank'
                          );
                        }
                      : handleRestart
                  }
                  disabled={restartJobMutation.isPending}
                  aria-label="Restart Job"
                >
                  <RotateCcw className="size-4" />
                </Button>
              </Tooltip>
            )}

          {job.status === JobStatus.running && (
            <StreamingDialog
              url={`/api/job/${job.id}`}
              method="PATCH"
              dialogTitle="Mark as completed"
              tooltipText="Mark as completed"
            >
              <Button variant="outline" size="sm" aria-label="Mark as completed">
                <Check className="size-4" />
              </Button>
            </StreamingDialog>
          )}
        </div>
      </CardContent>
    </Card>
  );
};
