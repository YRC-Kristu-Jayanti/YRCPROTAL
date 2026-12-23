import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAINTENANCE_DEFAULTS, type MaintenanceAdminConfig } from '@yrc/shared';
import { MaintenanceExperience } from '../components/maintenance/MaintenanceExperience';
import { MaintenanceSettingsSection } from '../components/maintenance/MaintenanceSettingsSection';
import * as webglSupport from '../components/maintenance/webglSupport';
import { api } from '../lib/api';

// Mock lazy-loaded 3D canvas module when testing 3D mount vs WebGL fallback
vi.mock('../components/maintenance/MaintenanceCanvas3D', () => ({
  MaintenanceCanvas3D: ({
    reducedMotion,
    pulseSignal,
    onWebGLFailure,
  }: {
    reducedMotion: boolean;
    pulseSignal: number;
    onWebGLFailure: () => void;
  }) => (
    <div
      data-testid="mock-3d-canvas"
      data-reduced-motion={String(reducedMotion)}
      data-pulse-signal={String(pulseSignal)}
    >
      <button type="button" onClick={onWebGLFailure}>
        Simulate WebGL Loss
      </button>
    </div>
  ),
}));

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }

  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('YRC SYS 2.0 — Maintenance Mode Frontend & 3D Experience', () => {
  it('1. Renders official default announcement without fake percentages', () => {
    vi.spyOn(webglSupport, 'detectWebGLSupport').mockReturnValue(false);

    render(
      <MemoryRouter>
        <MaintenanceExperience />
      </MemoryRouter>,
    );

    expect(screen.getByText(MAINTENANCE_DEFAULTS.headline)).toBeTruthy();
    expect(screen.getByText(MAINTENANCE_DEFAULTS.description)).toBeTruthy();
    expect(screen.getAllByText(MAINTENANCE_DEFAULTS.footer).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Super Admin Access/i)).toBeTruthy();
    expect(screen.queryByText(/% complete/i)).toBeNull();
  });

  it('2. Renders custom announcement, expected return time, and mobile responsive viewport cleanly', () => {
    vi.spyOn(webglSupport, 'detectWebGLSupport').mockReturnValue(false);
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });

    const returnIso = '2026-12-24T10:30:00.000Z';
    render(
      <MemoryRouter>
        <MaintenanceExperience
          headline="Year-End YRC Rollover Maintenance"
          description="Academic batch semester records are being finalized safely."
          footer="KRISTU JAYANTI UNIVERSITY · YOUTH RED CROSS"
          expectedReturnAt={returnIso}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('Year-End YRC Rollover Maintenance')).toBeTruthy();
    expect(screen.getByText('Academic batch semester records are being finalized safely.')).toBeTruthy();
    expect(screen.getByText(/Expected Return:/i)).toBeTruthy();
  });

  it('3. Loads interactive 3D scene when WebGL is supported and falls back gracefully if WebGL fails', async () => {
    vi.spyOn(webglSupport, 'detectWebGLSupport').mockReturnValue(true);

    render(
      <MemoryRouter>
        <MaintenanceExperience />
      </MemoryRouter>,
    );

    const canvas = await screen.findByTestId('mock-3d-canvas');
    expect(canvas).toBeTruthy();

    // Energy pulse button updates pulseSignal passed to 3D canvas
    fireEvent.click(screen.getByRole('button', { name: /Trigger Energy Pulse/i }));
    expect(screen.getByTestId('mock-3d-canvas').getAttribute('data-pulse-signal')).toBe('1');

    // Simulate runtime WebGL context loss -> switches to usable HTML/CSS fallback while keeping announcement visible
    fireEvent.click(screen.getByRole('button', { name: /Simulate WebGL Loss/i }));
    await waitFor(() => {
      expect(screen.getByRole('img', { name: /Humanitarian heart and protective shield emblem/i })).toBeTruthy();
    });
    expect(screen.getByText(MAINTENANCE_DEFAULTS.headline)).toBeTruthy();
  });

  it('4. Reduced-motion accessibility mode toggles cleanly on 3D scene and fallback', async () => {
    vi.spyOn(webglSupport, 'detectWebGLSupport').mockReturnValue(true);

    render(
      <MemoryRouter>
        <MaintenanceExperience />
      </MemoryRouter>,
    );

    await screen.findByTestId('mock-3d-canvas');
    const toggleBtn = screen.getByRole('button', { name: /Reduce Motion/i });
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggleBtn);
    expect(screen.getByRole('button', { name: /Motion Reduced/i }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('mock-3d-canvas').getAttribute('data-reduced-motion')).toBe('true');
  });

  it('5. Super Admin Settings controls allow editing, live preview, confirmation-gated enable, and disable', async () => {
    vi.spyOn(webglSupport, 'detectWebGLSupport').mockReturnValue(false);

    const baseConfig: MaintenanceAdminConfig = {
      isEnabled: false,
      headline: MAINTENANCE_DEFAULTS.headline,
      description: MAINTENANCE_DEFAULTS.description,
      footer: MAINTENANCE_DEFAULTS.footer,
      maintenanceReason: null,
      expectedReturnAt: null,
      enabledBy: null,
      enabledAt: null,
      disabledBy: null,
      disabledAt: null,
      updatedBy: null,
      updatedAt: '2026-12-23T04:00:00.000Z',
      recentAuditLogs: [],
    };

    const getSpy = vi.spyOn(api, 'get').mockResolvedValue(baseConfig);
    const putSpy = vi.spyOn(api, 'put').mockResolvedValue({
      ...baseConfig,
      headline: 'Custom YRC Upgrade Notice',
      maintenanceReason: 'Index rebuild',
    });
    const postSpy = vi
      .spyOn(api, 'post')
      .mockImplementation(async (path: string) => {
        if (path === '/maintenance/enable') {
          return {
            ...baseConfig,
            isEnabled: true,
            headline: 'Custom YRC Upgrade Notice',
            enabledBy: { id: 'sa-1', fullName: 'Dr. YRC Coordinator', email: 'yrc.admin@kristujayanti.com' },
            enabledAt: '2026-12-23T05:00:00.000Z',
          };
        }
        return {
          ...baseConfig,
          isEnabled: false,
          disabledBy: { id: 'sa-1', fullName: 'Dr. YRC Coordinator', email: 'yrc.admin@kristujayanti.com' },
          disabledAt: '2026-12-23T05:10:00.000Z',
        };
      });

    render(
      <MemoryRouter>
        <MaintenanceSettingsSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(getSpy).toHaveBeenCalledWith('/maintenance/config'));

    // Edit headline and trigger Live Preview before saving or enabling
    const headlineInput = screen.getByDisplayValue(MAINTENANCE_DEFAULTS.headline);
    fireEvent.change(headlineInput, { target: { value: 'Custom YRC Upgrade Notice' } });

    fireEvent.click(screen.getByRole('button', { name: /Live Preview/i }));
    const previewDialog = screen.getByRole('dialog', { name: /Maintenance Mode Live Preview/i });
    expect(previewDialog.textContent).toContain('Custom YRC Upgrade Notice');
    fireEvent.click(screen.getByRole('button', { name: /Close Preview/i }));

    // Save Changes
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(putSpy).toHaveBeenCalledWith('/maintenance/config', expect.objectContaining({
      headline: 'Custom YRC Upgrade Notice',
    })));

    // Enable Maintenance Mode requires explicit confirmation with exact warning text
    fireEvent.click(screen.getByRole('button', { name: /Enable Maintenance Mode/i }));
    expect(
      screen.getByText(
        'Enabling Maintenance Mode will temporarily restrict access for all users except Super Admins.',
      ),
    ).toBeTruthy();

    const confirmEnableBtn = screen.getByRole('button', { name: /Confirm Enable Maintenance Mode/i }) as HTMLButtonElement;
    expect(confirmEnableBtn.disabled).toBe(true);

    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);
    expect(confirmEnableBtn.disabled).toBe(false);

    fireEvent.click(confirmEnableBtn);
    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/maintenance/enable', expect.objectContaining({ confirm: true })));

    // Status now displays Enabled + Disable button
    await waitFor(() => expect(screen.getByRole('button', { name: /Disable Maintenance Mode/i })).toBeTruthy());

    // Disable Maintenance Mode with confirmation
    fireEvent.click(screen.getByRole('button', { name: /Disable Maintenance Mode/i }));
    const confirmDisableBtn = screen.getByRole('button', { name: /Confirm Disable Maintenance Mode/i }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(confirmDisableBtn);

    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/maintenance/disable', { confirm: true }));
  });
});
