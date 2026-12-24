import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  Power,
  RotateCcw,
  Save,
  ShieldAlert,
} from 'lucide-react';
import {
  MAINTENANCE_DEFAULTS,
  type MaintenanceAdminConfig,
} from '@yrc/shared';
import { ApiError, api } from '../../lib/api';
import {
  GlassCard,
  Modal,
  StatusBadge,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
} from '../ui/GlassUI';
import { MaintenanceExperience } from './MaintenanceExperience';

function toDateTimeLocalValue(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDateTimeLocalValue(localVal: string): string | null {
  if (!localVal.trim()) return null;
  const parsed = new Date(localVal);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

export function MaintenanceSettingsSection({
  onStatusChanged,
}: {
  onStatusChanged?: (enabled: boolean) => void;
}) {
  const [config, setConfig] = useState<MaintenanceAdminConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [headline, setHeadline] = useState<string>(MAINTENANCE_DEFAULTS.headline);
  const [description, setDescription] = useState<string>(MAINTENANCE_DEFAULTS.description);
  const [footer, setFooter] = useState<string>(MAINTENANCE_DEFAULTS.footer);
  const [maintenanceReason, setMaintenanceReason] = useState('');
  const [expectedReturnLocal, setExpectedReturnLocal] = useState('');

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewDevice, setPreviewDevice] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [confirmMode, setConfirmMode] = useState<'enable' | 'disable' | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);

  const syncForm = (data: MaintenanceAdminConfig) => {
    setConfig(data);
    setHeadline(data.headline);
    setDescription(data.description);
    setFooter(data.footer);
    setMaintenanceReason(data.maintenanceReason ?? '');
    setExpectedReturnLocal(toDateTimeLocalValue(data.expectedReturnAt));
    onStatusChanged?.(data.isEnabled);
  };

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<MaintenanceAdminConfig>('/maintenance/config');
      syncForm(data);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load Maintenance Mode configuration.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      const updated = await api.put<MaintenanceAdminConfig>('/maintenance/config', {
        headline,
        description,
        footer,
        maintenanceReason: maintenanceReason.trim() || null,
        expectedReturnAt: fromDateTimeLocalValue(expectedReturnLocal),
      });
      syncForm(updated);
      setFeedback('Maintenance announcement and schedule saved.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save maintenance configuration.');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmToggle = async () => {
    if (!confirmMode || !confirmChecked) return;
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      if (confirmMode === 'enable') {
        const updated = await api.post<MaintenanceAdminConfig>('/maintenance/enable', {
          confirm: true,
          headline,
          description,
          footer,
          maintenanceReason: maintenanceReason.trim() || null,
          expectedReturnAt: fromDateTimeLocalValue(expectedReturnLocal),
        });
        syncForm(updated);
        setFeedback('Maintenance Mode is now ACTIVE. All non-Super Admin access is restricted.');
      } else {
        const updated = await api.post<MaintenanceAdminConfig>('/maintenance/disable', {
          confirm: true,
        });
        syncForm(updated);
        setFeedback('Maintenance Mode has been DISABLED. Full platform access restored.');
      }
      setConfirmMode(null);
      setConfirmChecked(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to change Maintenance Mode state.');
    } finally {
      setSaving(false);
    }
  };

  const resetDefaults = () => {
    setHeadline(MAINTENANCE_DEFAULTS.headline);
    setDescription(MAINTENANCE_DEFAULTS.description);
    setFooter(MAINTENANCE_DEFAULTS.footer);
  };

  if (loading && !config) {
    return (
      <GlassCard className="animate-pulse">
        <p className="text-xs text-zinc-400">Loading Maintenance Mode control console...</p>
      </GlassCard>
    );
  }

  return (
    <GlassCard mirror className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h3 className="font-display text-lg font-bold text-white">Maintenance Mode</h3>
            <StatusBadge status={config?.isEnabled ? 'ACTIVE' : 'INACTIVE'} />
          </div>
          <p className="mt-1 text-xs text-zinc-400">
            Super Admin emergency & scheduled maintenance control. Restricts platform access for Volunteers, Department Leaders, Joint Secretaries, and Department Admins while preserving Super Admin recovery access.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            className={btnSecondaryCls}
          >
            <Eye className="w-4 h-4 text-amber-300" />
            Live Preview
          </button>

          {config?.isEnabled ? (
            <button
              type="button"
              onClick={() => {
                setConfirmChecked(false);
                setConfirmMode('disable');
              }}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-sm px-4 py-2.5 transition-colors cursor-pointer"
            >
              <Power className="w-4 h-4" />
              Disable Maintenance Mode
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setConfirmChecked(false);
                setConfirmMode('enable');
              }}
              className={btnPrimaryCls}
            >
              <Power className="w-4 h-4" />
              Enable Maintenance Mode
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-rose-500/15 border border-rose-500/35 p-3 text-xs text-rose-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {feedback && (
        <div role="status" className="rounded-xl bg-emerald-500/15 border border-emerald-500/35 p-3 text-xs text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}

      {/* Current Operational Status Display */}
      {config && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3 rounded-2xl border border-white/10 bg-black/30 p-4 text-xs">
          <div>
            <p className="text-zinc-500 uppercase tracking-wider text-[10px]">Current Status</p>
            <p className="mt-1 font-semibold text-white">
              {config.isEnabled ? 'Enabled (Restricted)' : 'Disabled (Normal Operations)'}
            </p>
          </div>
          <div>
            <p className="text-zinc-500 uppercase tracking-wider text-[10px]">Enabled By</p>
            <p className="mt-1 font-medium text-zinc-200">
              {config.enabledBy ? `${config.enabledBy.fullName} (${config.enabledBy.email})` : '—'}
            </p>
          </div>
          <div>
            <p className="text-zinc-500 uppercase tracking-wider text-[10px]">Enabled At</p>
            <p className="mt-1 font-mono text-zinc-200">
              {config.enabledAt ? new Date(config.enabledAt).toLocaleString() : '—'}
            </p>
          </div>
          <div>
            <p className="text-zinc-500 uppercase tracking-wider text-[10px]">Expected Return</p>
            <p className="mt-1 font-mono text-amber-300 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5" />
              {config.expectedReturnAt ? new Date(config.expectedReturnAt).toLocaleString() : 'Not scheduled'}
            </p>
          </div>
        </div>
      )}

      {/* Announcement Configuration Form */}
      <form onSubmit={handleSave} className="space-y-4">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">
              Maintenance Headline *
            </label>
            <input
              required
              minLength={3}
              maxLength={200}
              value={headline}
              onChange={(e) => setHeadline(e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">
              Footer Attribution *
            </label>
            <input
              required
              minLength={2}
              maxLength={160}
              value={footer}
              onChange={(e) => setFooter(e.target.value)}
              className={`${inputCls} font-mono text-xs`}
            />
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-zinc-300 mb-1.5">
            Maintenance Announcement Description *
          </label>
          <textarea
            required
            minLength={10}
            maxLength={2000}
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className={inputCls}
          />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">
              Internal Maintenance Reason (Super Admin audit context)
            </label>
            <input
              maxLength={500}
              value={maintenanceReason}
              onChange={(e) => setMaintenanceReason(e.target.value)}
              placeholder="e.g. Semester eligibility batch recalibration & schema upgrade"
              className={inputCls}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">
              Expected Return Date & Time (optional)
            </label>
            <div className="flex gap-2">
              <input
                type="datetime-local"
                value={expectedReturnLocal}
                onChange={(e) => setExpectedReturnLocal(e.target.value)}
                className={inputCls}
              />
              {expectedReturnLocal && (
                <button
                  type="button"
                  onClick={() => setExpectedReturnLocal('')}
                  className={btnSecondaryCls}
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <button
            type="button"
            onClick={resetDefaults}
            className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-amber-300 transition-colors cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Restore Official Default Message
          </button>

          <button type="submit" disabled={saving} className={btnPrimaryCls}>
            <Save className="w-4 h-4" />
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      </form>

      {/* Recent Maintenance Audit History */}
      {config && config.recentAuditLogs.length > 0 && (
        <div className="pt-4 border-t border-white/10">
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-400 mb-2.5">
            Maintenance Governance Audit Trail
          </h4>
          <div className="space-y-2 max-h-48 overflow-y-auto text-xs">
            {config.recentAuditLogs.map((log) => (
              <div
                key={log.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/[0.03] border border-white/[0.06] px-3 py-2"
              >
                <div>
                  <span className="font-mono text-amber-300">{log.action}</span>
                  <span className="text-zinc-400 ml-2">
                    by {log.actorName ?? log.actorEmail ?? 'Super Admin'}
                  </span>
                </div>
                <span className="text-zinc-500 font-mono">
                  {new Date(log.createdAt).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Activation / Deactivation Explicit Confirmation Modal */}
      <Modal
        open={Boolean(confirmMode)}
        onClose={() => {
          setConfirmMode(null);
          setConfirmChecked(false);
        }}
        title={
          confirmMode === 'enable'
            ? 'Confirm Maintenance Mode Activation'
            : 'Confirm Maintenance Mode Deactivation'
        }
      >
        <div className="space-y-4">
          <div
            className={`rounded-xl p-4 border text-xs leading-relaxed flex items-start gap-3 ${
              confirmMode === 'enable'
                ? 'bg-rose-500/15 border-rose-500/35 text-rose-100'
                : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-100'
            }`}
          >
            <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
            <div>
              {confirmMode === 'enable' ? (
                <>
                  <p className="font-semibold">
                    Enabling Maintenance Mode will temporarily restrict access for all users except Super Admins.
                  </p>
                  <p className="mt-1.5 text-rose-200/80">
                    Active Volunteer, Department Leader, Joint Secretary, and Department Admin sessions will be blocked at the API level immediately, while in-flight transactions complete safely.
                  </p>
                </>
              ) : (
                <p className="font-semibold">
                  Disabling Maintenance Mode will immediately restore normal portal and API access for all KJU YRC users.
                </p>
              )}
            </div>
          </div>

          <label className="flex items-start gap-2.5 text-xs text-zinc-200 cursor-pointer">
            <input
              type="checkbox"
              checked={confirmChecked}
              onChange={(e) => setConfirmChecked(e.target.checked)}
              className="mt-0.5 accent-[#C8102E]"
            />
            <span>
              {confirmMode === 'enable'
                ? 'I understand that non-Super Admin access will be restricted and confirm enabling Maintenance Mode.'
                : 'I confirm that platform maintenance is complete and normal operations can resume.'}
            </span>
          </label>

          <div className="flex justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => {
                setConfirmMode(null);
                setConfirmChecked(false);
              }}
              className={btnSecondaryCls}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!confirmChecked || saving}
              onClick={handleConfirmToggle}
              className={confirmMode === 'enable' ? btnPrimaryCls : 'inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-sm px-4 py-2.5 disabled:opacity-50 cursor-pointer'}
            >
              {confirmMode === 'enable'
                ? 'Confirm Enable Maintenance Mode'
                : 'Confirm Disable Maintenance Mode'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Full-Screen Live Preview Modal */}
      {previewOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Maintenance Mode Live Preview"
          className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-[#080808]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-[#121212] px-4 py-3 sm:px-6">
            <div><p className="text-sm font-semibold text-white">Public page preview</p><p className="text-xs text-zinc-400">Preview only · changes are not saved until you choose Save Changes.</p></div>
            <div className="flex items-center gap-1 rounded-xl border border-white/10 bg-black/30 p-1" aria-label="Preview size">
              {(['desktop', 'tablet', 'mobile'] as const).map((device) => <button key={device} type="button" aria-pressed={previewDevice === device} onClick={() => setPreviewDevice(device)} className={`rounded-lg px-3 py-1.5 text-xs capitalize ${previewDevice === device ? 'bg-rose-700 text-white' : 'text-zinc-400 hover:text-white'}`}>{device}</button>)}
            </div>
          </div>
          <div className="flex min-h-0 flex-1 justify-center overflow-auto bg-[#050505] p-2 sm:p-5">
            <div className={`min-h-full overflow-hidden border border-white/15 bg-[#080808] shadow-2xl transition-[width,border-radius] duration-300 ${previewDevice === 'desktop' ? 'w-full rounded-none' : previewDevice === 'tablet' ? 'w-[820px] max-w-full rounded-2xl' : 'w-[390px] max-w-full rounded-2xl'}`}>
              <MaintenanceExperience headline={headline} description={description} footer={footer} expectedReturnAt={fromDateTimeLocalValue(expectedReturnLocal)} isPreview previewDevice={previewDevice} onClosePreview={() => setPreviewOpen(false)} />
            </div>
          </div>
        </div>
      )}
    </GlassCard>
  );
}
