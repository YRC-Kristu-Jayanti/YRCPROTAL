import React, { useEffect, useState } from 'react';
import { Database, Lock, ShieldAlert } from 'lucide-react';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { useAuth } from '../context/AuthContext';
import { api, apiRequest } from '../lib/api';
import { GlassCard, PageHeader, StatusBadge, btnPrimaryCls, btnSecondaryCls } from '../components/ui/GlassUI';
import { MaintenanceSettingsSection } from '../components/maintenance/MaintenanceSettingsSection';

export function SettingsPage() {
  const { user, hasPermission, refreshMaintenanceStatus } = useAuth();
  const [settings, setSettings] = useState<any[]>([]);
  const [logs, setLogs] = useState<{ systemLogs: any[]; attendanceLogs: any[] }>({
    systemLogs: [],
    attendanceLogs: [],
  });

  const canManageSettings = hasPermission(PERMISSIONS.SETTINGS_MANAGE);
  const isSuperAdmin = user?.role === ROLES.SUPER_ADMIN;

  const load = () => {
    if (canManageSettings) {
      api.get<any[]>('/settings').then(setSettings);
    }
    if (hasPermission(PERMISSIONS.AUDIT_LOGS_VIEW)) {
      api.get<{ systemLogs: any[]; attendanceLogs: any[] }>('/settings/audit-logs').then(setLogs);
    }
  };

  useEffect(() => {
    load();
  }, [canManageSettings]);

  const toggleSetting = async (key: string, currentVal: unknown) => {
    await api.patch(`/settings/${key}`, { value: !currentVal });
    load();
  };

  const downloadBackup = async () => {
    const res = await apiRequest<Response>('/settings/backup-export', { raw: true });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kju-yrc-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="System Settings & Audit Logs"
        subtitle="Institutional configuration, database backup export, and immutable security audit logs"
        actions={
          canManageSettings && (
            <button type="button" onClick={downloadBackup} className={btnPrimaryCls}>
              <Database className="w-4 h-4" /> Export JSON Backup
            </button>
          )
        }
      />

      {isSuperAdmin && (
        <MaintenanceSettingsSection onStatusChanged={() => { void refreshMaintenanceStatus(); }} />
      )}

      {canManageSettings && (
        <GlassCard className="space-y-4">
          <h3 className="font-display font-bold text-white flex items-center gap-2">
            <Lock className="w-4 h-4 text-amber-400" /> Institutional Configuration
          </h3>
          <div className="divide-y divide-white/[0.06]">
            {settings.map((s) => {
              const locked = s.key === 'institution_name' || s.key === 'institution_short_name';
              const isBool = typeof s.value_json === 'boolean';
              return (
                <div key={s.key} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <p className="font-mono font-semibold text-white">{s.key}</p>
                    <p className="text-zinc-400">{s.description}</p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-amber-300">{JSON.stringify(s.value_json)}</span>
                    {locked ? (
                      <StatusBadge status="LOCKED" />
                    ) : isBool ? (
                      <button
                        type="button"
                        onClick={() => toggleSetting(s.key, s.value_json)}
                        className={`${btnSecondaryCls} py-1 px-3 text-xs`}
                      >
                        Toggle
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </GlassCard>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <GlassCard>
          <h3 className="font-display font-bold text-white mb-3 flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-[#FB7185]" /> Attendance Audit Trail
          </h3>
          <div className="space-y-2 max-h-96 overflow-y-auto text-xs">
            {logs.attendanceLogs.length === 0 ? (
              <p className="text-zinc-500 py-4">No attendance audit entries yet.</p>
            ) : (
              logs.attendanceLogs.map((l) => (
                <div key={l.id} className="p-3 rounded-xl bg-white/[0.03] border border-white/[0.06]">
                  <div className="flex justify-between">
                    <span className="font-semibold text-white">{l.volunteer_name} ({l.registration_number})</span>
                    <StatusBadge status={l.action} />
                  </div>
                  <p className="text-zinc-400 mt-1">{l.event_title} • Reason: {l.reason}</p>
                  <p className="text-zinc-500 mt-0.5">By {l.performed_by_name ?? 'Deleted account'} • {new Date(l.performed_at).toLocaleString()}</p>
                </div>
              ))
            )}
          </div>
        </GlassCard>

        <GlassCard>
          <h3 className="font-display font-bold text-white mb-3">System Security Audit Log</h3>
          <div className="space-y-2 max-h-96 overflow-y-auto text-xs">
            {logs.systemLogs.length === 0 ? (
              <p className="text-zinc-500 py-4">System audit log visible to Super Admin.</p>
            ) : (
              logs.systemLogs.map((l) => (
                <div key={l.id} className="p-3 rounded-xl bg-white/[0.03] border border-white/[0.06]">
                  <div className="flex justify-between">
                    <span className="font-mono text-amber-300">{l.action}</span>
                    <span className="text-zinc-500">{new Date(l.created_at).toLocaleString()}</span>
                  </div>
                  <p className="text-zinc-300 mt-1">Actor: {l.actor_name ?? l.actor_email ?? 'System'}</p>
                </div>
              ))
            )}
          </div>
        </GlassCard>
      </div>
    </div>
  );
}
