import React from 'react';
import type { MaintenancePublicStatus } from '@yrc/shared';
import { MaintenanceExperience } from '../components/maintenance/MaintenanceExperience';

export function MaintenancePage({
  status,
  onRetryStatus,
  checkingStatus,
}: {
  status: MaintenancePublicStatus;
  onRetryStatus: () => void;
  checkingStatus: boolean;
}) {
  return (
    <MaintenanceExperience
      headline={status.headline}
      description={status.description}
      footer={status.footer}
      expectedReturnAt={status.expectedReturnAt}
      onRetryStatus={onRetryStatus}
      checkingStatus={checkingStatus}
    />
  );
}
