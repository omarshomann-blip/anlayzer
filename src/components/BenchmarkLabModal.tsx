import React from 'react';
import type { HybridSettings } from '../types/chess';
import type { ActiveGitHubJob } from '../review/activeJobsStore';
import type { GitHubSyncState } from '../review/githubSync';
import { LabShell } from './lab/LabShell';

interface BenchmarkLabModalProps {
  open: boolean;
  settings: HybridSettings;
  onClose: () => void;
  onSyncStatusChange?: (state: GitHubSyncState) => void;
  onBenchmarkJobChange?: (job: ActiveGitHubJob) => void;
}

/**
 * Clean v6.0 (rev 600) entry point replacing the legacy monolithic modal
 * while preserving 100% prop compatibility with App.tsx and SettingsModal.tsx.
 */
export const BenchmarkLabModal: React.FC<BenchmarkLabModalProps> = ({
  open,
  settings,
  onClose,
}) => {
  return <LabShell open={open} settings={settings} onClose={onClose} />;
};
