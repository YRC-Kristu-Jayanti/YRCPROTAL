import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAINTENANCE_DEFAULTS, type MaintenanceAdminConfig } from '@yrc/shared';
import { MaintenanceExperience } from '../components/maintenance/MaintenanceExperience';
import { MaintenanceSettingsSection } from '../components/maintenance/MaintenanceSettingsSection';
import { api } from '../lib/api';

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = (query: string) => ({
      matches: query.includes('reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
  }
  if (!HTMLDialogElement.prototype.showModal) HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  if (!HTMLDialogElement.prototype.close) HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('YRC SYS 2.0 — Cinematic Maintenance Mode', () => {
  it('renders editorial announcement, humanitarian photo, service status and improvement sections', () => {
    render(<MemoryRouter><MaintenanceExperience /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: /Humanity Never Stops.*Neither Do We\./ })).toBeTruthy();
    expect(screen.getByAltText(/Kristu Jayanti University campus building/i)).toBeTruthy();
    expect(screen.getByText(/Volunteer account management/i)).toBeTruthy();
    expect(screen.getByText(/Department records/i)).toBeTruthy();
    expect(screen.getByText(/Historical data integrity/i)).toBeTruthy();
    expect(screen.getByText(/Improving with care/i)).toBeTruthy();
    expect(screen.queryByText(/% complete/i)).toBeNull();
  });

  it('renders custom announcement and optional return time', () => {
    render(<MemoryRouter><MaintenanceExperience headline="Service update" description="We are improving YRC account tools." footer="YRC KJU" expectedReturnAt="2026-12-24T10:30:00.000Z" /></MemoryRouter>);
    expect(screen.getByText('Service update')).toBeTruthy();
    expect(screen.getByText('We are improving YRC account tools.')).toBeTruthy();
    expect(screen.getByText(/Expected return/i)).toBeTruthy();
  });

  it('supports preview device sizes, live edits and confirmation-gated maintenance controls', async () => {
    const base: MaintenanceAdminConfig = { isEnabled: false, headline: MAINTENANCE_DEFAULTS.headline, description: MAINTENANCE_DEFAULTS.description, footer: MAINTENANCE_DEFAULTS.footer, maintenanceReason: null, expectedReturnAt: null, enabledBy: null, enabledAt: null, disabledBy: null, disabledAt: null, updatedBy: null, updatedAt: '2026-12-23T04:00:00.000Z', recentAuditLogs: [] };
    const getSpy = vi.spyOn(api, 'get').mockResolvedValue(base);
    const putSpy = vi.spyOn(api, 'put').mockResolvedValue({ ...base, headline: 'Custom YRC Upgrade Notice' });
    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (path: string) => ({ ...base, isEnabled: path.endsWith('/enable') }));
    render(<MemoryRouter><MaintenanceSettingsSection /></MemoryRouter>);
    await waitFor(() => expect(getSpy).toHaveBeenCalledWith('/maintenance/config'));
    fireEvent.change(screen.getByDisplayValue(MAINTENANCE_DEFAULTS.headline), { target: { value: 'Custom YRC Upgrade Notice' } });
    fireEvent.click(screen.getByRole('button', { name: /Live Preview/i }));
    expect(screen.getByRole('dialog', { name: /Maintenance Mode Live Preview/i }).textContent).toContain('Custom YRC Upgrade Notice');
    for (const size of ['tablet', 'mobile', 'desktop']) {
      fireEvent.click(screen.getByRole('button', { name: size }));
      expect(screen.getByRole('button', { name: size }).getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('maintenance-experience').getAttribute('data-preview-device')).toBe(size);
    }
    fireEvent.click(screen.getByRole('button', { name: /Close preview/i }));
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(putSpy).toHaveBeenCalledWith('/maintenance/config', expect.objectContaining({ headline: 'Custom YRC Upgrade Notice' })));
    fireEvent.click(screen.getByRole('button', { name: /Enable Maintenance Mode/i }));
    const enable = screen.getByRole('button', { name: /Confirm Enable Maintenance Mode/i }) as HTMLButtonElement;
    expect(enable.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(enable);
    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/maintenance/enable', expect.objectContaining({ confirm: true })));
    fireEvent.click(screen.getAllByRole('button', { name: /Disable Maintenance Mode/i })[0]);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Confirm Disable Maintenance Mode/i }));
    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/maintenance/disable', { confirm: true }));
  });
});
