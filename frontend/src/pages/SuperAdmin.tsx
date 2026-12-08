import { useState, useEffect, useCallback } from 'react';
import { Navigate } from 'react-router-dom';
import { useAdminAuth } from '../hooks/useAdminAuth';
import type { Message, AdminStats } from '../types/api';
import { dotsForCols, normalCols } from '../lib/printerGeometry';
import { displayBody } from '../lib/messageText';

interface AdminPrinter {
  id: string;
  name: string;
  description?: string;
  location?: string;
  print_width_dots: number;
  emoji_mode: 'glyph' | 'text';
  image_cut: 'same' | 'separate';
  active: boolean | number;
  hidden: boolean | number;
  paused?: boolean | number;
  last_seen?: string;
  client_version?: string | null;
}

interface SuperAdminProps {
  onOpenModal: (msg: Message) => void;
}

const PAGE_SIZE = 50;

function lastSeenLabel(last_seen?: string): string {
  if (!last_seen) return 'never';
  const m = Math.floor((Date.now() - new Date(last_seen + 'Z').getTime()) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

export default function SuperAdmin({ onOpenModal }: SuperAdminProps) {
  const { token, logout, authFetch } = useAdminAuth();

  // Dashboard state
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [printers, setPrinters] = useState<AdminPrinter[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [msgOffset, setMsgOffset] = useState(0);
  const [filterPrinter, setFilterPrinter] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);

  const loadStats = useCallback(async () => {
    try {
      const res = await authFetch('/api/admin/stats');
      const data = await res.json() as { stats: AdminStats };
      setStats(data.stats);
    } catch { /**/ }
  }, [authFetch]);

  const loadPrinters = useCallback(async () => {
    try {
      const res = await authFetch('/api/admin/printers');
      const data = await res.json() as { printers: AdminPrinter[] };
      setPrinters(data.printers ?? []);
    } catch { /**/ }
  }, [authFetch]);

  // One page of the message log, for the printer filter in effect.
  const fetchMessagePage = useCallback(async (offset: number): Promise<Message[]> => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
    if (filterPrinter) params.set('printer_id', filterPrinter);
    const res = await authFetch(`/api/admin/messages?${params}`);
    const data = await res.json() as { messages: Message[] };
    return data.messages ?? [];
  }, [authFetch, filterPrinter]);

  const loadMoreMessages = useCallback(async () => {
    try {
      const msgs = await fetchMessagePage(msgOffset);
      setMessages((prev) => [...prev, ...msgs]);
      setMsgOffset((prev) => prev + msgs.length);
    } catch { /**/ }
  }, [fetchMessagePage, msgOffset]);

  // Load stats and printers once signed in
  useEffect(() => {
    if (!token) return;
    loadStats();
    loadPrinters();
  }, [token, loadStats, loadPrinters]);

  // Load the first page of messages once signed in, and again when the filter
  // changes. A response for a filter you've already left is dropped.
  useEffect(() => {
    if (!token) return;
    let stale = false;
    fetchMessagePage(0)
      .then((msgs) => {
        if (stale) return;
        setMessages(msgs);
        setMsgOffset(msgs.length);
      })
      .catch(() => { /**/ });
    return () => { stale = true; };
  }, [token, fetchMessagePage]);

  async function savePrinter(p: AdminPrinter, updates: Partial<AdminPrinter>) {
    setSavingId(p.id);
    try {
      const res = await authFetch(`/api/admin/printers/${p.id}`, {
        method: 'PATCH',
        body: JSON.stringify(updates),
      });
      const data = await res.json() as { success: boolean; error?: string };
      if (!data.success) alert(data.error ?? 'Save failed.');
      else await loadPrinters();
    } catch { /**/ }
    finally { setSavingId(null); }
  }

  async function deletePrinter(p: AdminPrinter) {
    if (!confirm(`Permanently delete "${p.name}" and ALL its messages? This cannot be undone.`)) return;
    try {
      await authFetch(`/api/admin/printers/${p.id}`, { method: 'DELETE' });
      await loadPrinters();
    } catch (err) { alert((err as Error).message); }
  }

  if (!token) return <Navigate to="/admin/login" replace />;

  return (
    <section className="tab-panel active">
      <div id="admin-dashboard">
        <div
          className="panel-header"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}
        >
          <div>
            <h1>Super Admin Dashboard</h1>
            <p>Manage printers and view message history.</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {stats && (
              <div className="admin-stat-row">
                <span>Total: <strong>{stats.total}</strong></span>{' '}
                <span>Printed: <strong>{stats.printed}</strong></span>{' '}
                <span>Failed: <strong>{stats.failed}</strong></span>{' '}
                <span>Web: <strong>{stats.from_web}</strong> · API: <strong>{stats.from_api}</strong> · Email: <strong>{stats.from_email}</strong></span>
              </div>
            )}
            <button className="btn btn-outline btn-sm" onClick={logout}>Sign Out</button>
          </div>
        </div>

        {/* Printers */}
        <div className="admin-section">
          <div className="admin-section-header">
            <h2>Printers</h2>
            <button className="btn btn-outline btn-sm" onClick={loadPrinters}>↻ Refresh</button>
          </div>
          <div className="admin-table-wrap">
            {printers.length === 0 ? (
              <div className="admin-loading">No printers registered.</div>
            ) : (
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Name</th><th>Description</th><th>Location</th>
                    <th>Chars/line</th><th>Emoji</th><th>Images</th><th>Status</th><th>Visible</th><th>Last Seen</th><th>Client</th><th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {printers.map((p) => (
                    <PrinterRow
                      key={p.id}
                      printer={p}
                      saving={savingId === p.id}
                      onSave={(updates) => savePrinter(p, updates)}
                      onDelete={() => deletePrinter(p)}
                      onToggleActive={() => savePrinter(p, { active: p.active ? 0 : 1 })}
                      onToggleHidden={() => savePrinter(p, { hidden: p.hidden ? 0 : 1 })}
                      lastSeenLabel={lastSeenLabel(p.last_seen)}
                    />
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        {/* Messages */}
        <div className="admin-section">
          <div className="admin-section-header">
            <h2>Message History</h2>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <select
                className="admin-filter-select"
                value={filterPrinter}
                onChange={(e) => setFilterPrinter(e.target.value)}
              >
                <option value="">All Printers</option>
                {printers.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
              <button className="btn btn-outline btn-sm" onClick={loadMoreMessages}>Load More</button>
            </div>
          </div>
          <div className="admin-table-wrap">
            {messages.length === 0 ? (
              <div className="admin-loading">No messages found.</div>
            ) : (
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Time</th><th>Printer</th><th>From</th><th>Source</th>
                    <th>Body</th><th>Image</th><th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {messages.map((m) => (
                    <tr key={m.id}>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 11 }}>
                        {new Date(m.created_at + 'Z').toLocaleString()}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{m.printer_name ?? m.printer_id.slice(0, 8)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{m.sender_name ?? '—'}</td>
                      <td style={{ textTransform: 'capitalize', whiteSpace: 'nowrap' }}>{m.source}</td>
                      <td>
                        <div
                          className="msg-body-preview"
                          style={{ cursor: 'pointer' }}
                          onClick={() => onOpenModal(m)}
                        >
                          {(displayBody(m) ?? '').slice(0, 80) || '—'}
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {m.image_path ? (
                          <img
                            className="msg-image-thumb"
                            src={`/uploads/${m.image_path}`}
                            alt="img"
                            onClick={() => window.open(`/uploads/${m.image_path}`)}
                            style={{ cursor: 'pointer' }}
                          />
                        ) : '—'}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className={`status-badge status-${m.status}`}>{m.status}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

interface PrinterRowProps {
  printer: AdminPrinter;
  saving: boolean;
  lastSeenLabel: string;
  onSave: (updates: Partial<AdminPrinter>) => void;
  onDelete: () => void;
  onToggleActive: () => void;
  onToggleHidden: () => void;
}

function PrinterRow({ printer: p, saving, lastSeenLabel, onSave, onDelete, onToggleActive, onToggleHidden }: PrinterRowProps) {
  const [name, setName] = useState(p.name);
  const [description, setDescription] = useState(p.description ?? '');
  const [location, setLocation] = useState(p.location ?? '');
  const [cols, setCols] = useState(normalCols(p.print_width_dots));
  const [emojiMode, setEmojiMode] = useState(p.emoji_mode);
  const [imageCut, setImageCut] = useState(p.image_cut);

  return (
    <tr className={!p.active ? 'inactive' : ''}>
      <td><input className="admin-inline-input" value={name} onChange={(e) => setName(e.target.value)} style={{ minWidth: 120 }} /></td>
      <td><input className="admin-inline-input" value={description} onChange={(e) => setDescription(e.target.value)} style={{ minWidth: 120 }} /></td>
      <td><input className="admin-inline-input" value={location} onChange={(e) => setLocation(e.target.value)} style={{ minWidth: 100 }} /></td>
      <td>
        <input
          className="admin-inline-input"
          type="number"
          min={11}
          max={85}
          value={cols}
          onChange={(e) => setCols(Number(e.target.value))}
          style={{ width: 60, minWidth: 60 }}
          title="Normal-size characters per line: 32 most 58mm, 42 narrow 80mm, 48 most 80mm"
        />
      </td>
      <td>
        <select
          className="admin-inline-select"
          value={emojiMode}
          onChange={(e) => setEmojiMode(e.target.value as 'glyph' | 'text')}
        >
          <option value="glyph">Pictures</option>
          <option value="text">Text</option>
        </select>
      </td>
      <td>
        <select
          className="admin-inline-select"
          value={imageCut}
          onChange={(e) => setImageCut(e.target.value as 'same' | 'separate')}
          title="Same receipt as the text, or a separate receipt with its own cut"
        >
          <option value="same">Same</option>
          <option value="separate">Separate</option>
        </select>
      </td>
      <td>
        <span className={`status-badge ${p.active ? 'status-printed' : 'status-failed'}`}>
          {p.active ? 'Active' : 'Inactive'}
        </span>
        {!!p.paused && (
          <span className="status-badge status-pending" style={{ marginLeft: 4 }} title="Paused by its owner — messages wait on the server">
            Paused
          </span>
        )}
      </td>
      <td>
        <span className={`status-badge ${p.hidden ? 'status-failed' : 'status-printed'}`}>
          {p.hidden ? 'Hidden' : 'Visible'}
        </span>
      </td>
      <td style={{ color: 'var(--fg-muted)', whiteSpace: 'nowrap' }}>{lastSeenLabel}</td>
      <td style={{ color: 'var(--fg-muted)', whiteSpace: 'nowrap' }}>{p.client_version ?? (p.last_seen ? 'old' : '—')}</td>
      <td className="admin-actions">
        <button
          className="btn btn-sm btn-save"
          disabled={saving}
          onClick={() => onSave({ name, description, location, print_width_dots: dotsForCols(cols), emoji_mode: emojiMode, image_cut: imageCut })}
        >
          {saving ? '…' : 'Save'}
        </button>
        <button className="btn btn-sm btn-toggle" onClick={onToggleActive}>
          {p.active ? 'Deactivate' : 'Activate'}
        </button>
        <button className="btn btn-sm btn-hide" onClick={onToggleHidden}>
          {p.hidden ? 'Unhide' : 'Hide'}
        </button>
        <button className="btn btn-sm btn-danger" onClick={onDelete}>Delete</button>
      </td>
    </tr>
  );
}
