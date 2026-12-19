'use client';

import { useEffect, useState, useCallback } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { User } from '@/lib/database.types';
import Header from '@/components/Header';
import BottomNav from '@/components/BottomNav';
import { Palmtree, Stethoscope, ArrowLeft, User as UserIcon, Minus, Plus, UserX, Trash2, UserCheck, UserPlus, Copy, X, KeyRound, Receipt, ChevronDown } from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import type { LeaveSummary } from '@/lib/leaveBalance';
import { carriedText } from '@/lib/useLeaveFigures';

type StaffRow = Pick<
    User,
    | 'id'
    | 'phone_e164'
    | 'full_name'
    | 'job_title'
    | 'role'
    | 'medical_claim_balance'
    | 'is_active'
    | 'hourly_rate'
    | 'email'
    | 'created_at'
> & {
    /** Missing on a row just added in this session; the next load fills it in. */
    special_leave_days_this_year?: number;
    start_date?: string | null;
    annual_entitlement?: number | null;
    medical_entitlement?: number | null;
    default_annual_entitlement?: number;
    default_medical_entitlement?: number;
    leave?: LeaveSummary;
};

async function jsonOrError(res: Response): Promise<{ ok: boolean; data: unknown; error?: string }> {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) return { ok: false, data, error: (data.error as string) ?? `Request failed (${res.status})` };
    return { ok: true, data };
}

export default function AdminStaffPage() {
    const { user, profile, loading } = useAuth();
    const router = useRouter();
    const { slug } = useParams<{ slug: string }>();
    const toast = useToast();

    const [staff, setStaff] = useState<StaffRow[]>([]);
    const [staffLoading, setStaffLoading] = useState(true);
    const [updating, setUpdating] = useState<string | null>(null);
    const [editingRate, setEditingRate] = useState<string | null>(null);
    const [rateInput, setRateInput] = useState('');
    const [editingCap, setEditingCap] = useState<string | null>(null);
    const [capInput, setCapInput] = useState('');

    // Add-staff form state
    const [showAddForm, setShowAddForm] = useState(false);
    const [creating, setCreating] = useState(false);
    const [newStaff, setNewStaff] = useState({
        full_name: '',
        phone: '',
        job_title: '',
        pin: '',
        hourly_rate: '',
        role: 'staff' as User['role'],
        start_date: '',
    });
    const [createdCreds, setCreatedCreds] = useState<{ phone: string; tempPin: string; name: string } | null>(null);
    const [resetPinModal, setResetPinModal] = useState<{ userId: string; userName: string; phone: string } | null>(null);
    const [resetPinValue, setResetPinValue] = useState('');
    const [search, setSearch] = useState('');
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
    const [openId, setOpenId] = useState<string | null>(null);

    const isOwner = profile?.role === 'owner';

    useEffect(() => {
        if (loading) return;
        if (!user) { router.push('/login'); return; }
        if (profile && !isOwner) router.push(`/c/${slug}/admin`);
    }, [loading, user, profile, isOwner, router]);

    const fetchStaff = useCallback(async () => {
        const res = await fetch('/api/admin/users', { cache: 'no-store' });
        const { ok, data, error } = await jsonOrError(res);
        if (ok) {
            setStaff(((data as { users: StaffRow[] }).users) ?? []);
        } else {
            toast(error ?? 'Failed to load staff', 'error');
        }
        setStaffLoading(false);
    }, [toast]);

    useEffect(() => {
        if (isOwner) fetchStaff();
    }, [isOwner, fetchStaff]);

    // Escape closes the open details panel and hands focus back to its toggle button
    useEffect(() => {
        if (!openId) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape' || resetPinModal) return;
            setOpenId(null);
            document.getElementById(`staff-toggle-${openId}`)?.focus();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [openId, resetPinModal]);

    const patchUser = async (
        userId: string,
        body: Record<string, unknown>,
        opts?: { successToast?: string; errorPrefix?: string },
    ): Promise<StaffRow | null> => {
        const res = await fetch(`/api/admin/users/${userId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const { ok, data, error } = await jsonOrError(res);
        if (!ok) {
            toast(`${opts?.errorPrefix ?? 'Update failed'}: ${error}`, 'error');
            return null;
        }
        if (opts?.successToast) toast(opts.successToast, 'success');
        return (data as { user: StaffRow }).user;
    };

    // The owner's -/+ adds or subtracts days for the current year; the server works out the new figure.
    const updateBalance = async (
        userId: string,
        kind: 'annual' | 'medical',
        delta: number,
    ) => {
        setUpdating(userId);
        const updated = await patchUser(userId, { [`${kind}_leave_adjustment`]: delta }, { errorPrefix: 'Failed to update balance' });
        if (updated) await fetchStaff();
        setUpdating(null);
    };

    const saveTerms = async (userId: string, body: Record<string, unknown>) => {
        setUpdating(userId);
        const updated = await patchUser(userId, body, { errorPrefix: 'Failed to save', successToast: 'Saved' });
        if (updated) await fetchStaff();
        setUpdating(null);
    };

    const saveClaimCap = async (userId: string) => {
        setUpdating(userId);
        const updated = await patchUser(userId, { medical_claim_balance: capInput.trim() }, { errorPrefix: 'Failed to update claim cap' });
        if (updated) {
            setStaff(staff.map(s => (s.id === userId ? { ...s, medical_claim_balance: updated.medical_claim_balance } : s)));
            setEditingCap(null);
        }
        setUpdating(null);
    };

    const updateRole = async (userId: string, newRole: User['role']) => {
        const roleLabel = newRole === 'part_timer' ? 'Part-timer' : newRole.charAt(0).toUpperCase() + newRole.slice(1);
        if (!confirm(`Are you sure you want to change this user's role to ${roleLabel}?`)) return;
        setUpdating(userId);
        const updated = await patchUser(userId, { role: newRole }, { errorPrefix: 'Failed to change role' });
        if (updated) await fetchStaff();
        setUpdating(null);
    };

    const toggleUserStatus = async (userId: string, currentStatus: boolean) => {
        const action = currentStatus ? 'disable' : 'enable';
        if (!confirm(`Are you sure you want to ${action} this user? ${currentStatus ? 'They will not be able to access the system.' : 'They will regain access to the system.'}`)) return;
        setUpdating(userId);
        const updated = await patchUser(
            userId,
            { is_active: !currentStatus },
            { errorPrefix: `Failed to ${action} user` },
        );
        if (updated) setStaff(staff.map(s => (s.id === userId ? { ...s, is_active: updated.is_active } : s)));
        setUpdating(null);
    };

    const removeUser = async (userId: string, userName: string) => {
        if (!confirm(`Remove ${userName} from this café?\n\nThey will lose access and drop off the active roster. Their records — leave, timesheets, and pay history — are kept, and you can re-add them later.`)) return;

        setUpdating(userId);
        const res = await fetch(`/api/admin/users/${userId}`, { method: 'DELETE' });
        const { ok, error } = await jsonOrError(res);
        if (ok) {
            setStaff(staff.filter(s => s.id !== userId));
            toast(`${userName} has been removed from this café.`, 'success');
        } else {
            toast(`Failed to remove user: ${error}`, 'error');
        }
        setUpdating(null);
    };

    const saveHourlyRate = async (userId: string) => {
        const rate = parseFloat(rateInput);
        if (isNaN(rate) || rate <= 0) return;
        setUpdating(userId);
        const updated = await patchUser(
            userId,
            { hourly_rate: rate },
            { errorPrefix: 'Failed to update rate', successToast: `Hourly rate updated to S$${rate}/hr` },
        );
        if (updated) setStaff(staff.map(s => (s.id === userId ? { ...s, hourly_rate: updated.hourly_rate } : s)));
        setEditingRate(null);
        setUpdating(null);
    };

    const resetPin = (userId: string, userName: string) => {
        const member = staff.find(s => s.id === userId);
        setResetPinValue('');
        setResetPinModal({ userId, userName, phone: member?.phone_e164 ?? '' });
    };

    const confirmResetPin = async () => {
        if (!resetPinModal) return;
        if (!/^\d{6}$/.test(resetPinValue)) {
            toast('PIN must be exactly 6 digits', 'error');
            return;
        }
        setUpdating(resetPinModal.userId);
        const res = await fetch(`/api/admin/users/${resetPinModal.userId}/reset-pin`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: resetPinValue }),
        });
        const { ok, data, error } = await jsonOrError(res);
        if (ok) {
            setCreatedCreds({
                phone: resetPinModal.phone,
                tempPin: (data as { tempPin: string }).tempPin,
                name: resetPinModal.userName,
            });
            toast('PIN updated — share the new credentials with the user', 'success');
        } else {
            toast(`Failed to update PIN: ${error}`, 'error');
        }
        setResetPinModal(null);
        setUpdating(null);
    };

    const createStaff = async () => {
        if (!newStaff.full_name.trim() || !newStaff.phone.trim() || !newStaff.pin.trim()) {
            toast('Name, phone, and PIN are required', 'error');
            return;
        }
        if (!/^\d{6}$/.test(newStaff.pin.trim())) {
            toast('PIN must be exactly 6 digits', 'error');
            return;
        }
        if (newStaff.role === 'part_timer' && !newStaff.hourly_rate) {
            toast('Hourly rate is required for part-timers', 'error');
            return;
        }
        // A half-typed date reads as empty, which would silently mean "today": refuse it instead.
        if ((document.getElementById('new-staff-start') as HTMLInputElement | null)?.validity.badInput) {
            toast('Start date is incomplete: finish it or clear it (blank means today)', 'error');
            return;
        }
        setCreating(true);
        try {
            const res = await fetch('/api/admin/users', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    full_name: newStaff.full_name.trim(),
                    phone: '+65' + newStaff.phone.trim(),
                    job_title: newStaff.job_title.trim() || null,
                    pin: newStaff.pin.trim(),
                    hourly_rate: newStaff.hourly_rate ? parseFloat(newStaff.hourly_rate) : null,
                    role: newStaff.role,
                    ...(newStaff.start_date ? { start_date: newStaff.start_date } : {}),
                }),
            });
            const { ok, data, error } = await jsonOrError(res);
            if (!ok) {
                toast(error ?? 'Failed to create user', 'error');
                return;
            }
            const payload = data as { phone_e164: string; tempPin: string; full_name: string };
            setCreatedCreds({ phone: payload.phone_e164, tempPin: payload.tempPin, name: payload.full_name });
            setNewStaff({ full_name: '', phone: '', job_title: '', pin: '', hourly_rate: '', role: 'staff', start_date: '' });
            setShowAddForm(false);
            await fetchStaff();
            toast('Staff account created', 'success');
        } catch (e: unknown) {
            toast(e instanceof Error ? e.message : 'Failed to create user', 'error');
        } finally {
            setCreating(false);
        }
    };

    const copyCreds = async () => {
        if (!createdCreds) return;
        const text = `Hi ${createdCreds.name}! 👋\n\nYour CafeOS login details:\n📱 Mobile: ${createdCreds.phone}\n🔑 PIN: ${createdCreds.tempPin}\n\nLogin at: ${window.location.origin}/login`;
        try {
            await navigator.clipboard.writeText(text);
            toast('Copied to clipboard', 'success');
        } catch {
            toast('Copy failed', 'error');
        }
    };

    const getRoleBadge = (role: User['role']) => {
        switch (role) {
            case 'owner':
                return { label: 'Owner', className: 'badge-success' };
            case 'manager':
                return { label: 'Manager', className: 'badge-info' };
            case 'part_timer':
                return { label: 'Part-timer', className: 'badge-info' };
            default:
                return { label: 'Staff', className: 'badge-neutral' };
        }
    };

    const annualRemaining = (m: StaffRow) => {
        if (!m.leave) return '-';
        if (m.leave.annualNotSet) return 'Not set';
        return m.leave.annual.remaining + m.leave.annual.carried;
    };

    const getInitials = (name: string) => {
        return name
            .split(' ')
            .map(n => n[0])
            .join('')
            .toUpperCase()
            .slice(0, 2);
    };

    const query = search.trim().toLowerCase();
    const visibleStaff = staff.filter(s => s.full_name.toLowerCase().includes(query));
    const notSetCount = staff.filter(s => s.role === 'part_timer' && s.leave?.annualNotSet).length;
    const staffSections = [
        { key: 'full-time', title: 'Full-time', members: visibleStaff.filter(s => s.role !== 'part_timer') },
        { key: 'part-time', title: 'Part-time', members: visibleStaff.filter(s => s.role === 'part_timer') },
    ];

    if (loading || !user || !profile || !isOwner) {
        return (
            <div className="loading" style={{ minHeight: '100vh' }}>
                <div className="spinner" />
            </div>
        );
    }

    return (
        <>
            <Header />
            <main className="page">
                <div className="container">
                    <section className="page-header animate-in">
                        <h1 className="page-title">Manage staff</h1>
                        <p className="page-subtitle">Manage leave balances for your team</p>
                    </section>

                    {/* Add Staff */}
                    <section className="section animate-in">
                        {!showAddForm ? (
                            <button
                                className="btn btn-primary btn-block"
                                onClick={() => setShowAddForm(true)}
                            >
                                <UserPlus size={18} />
                                <span>Add Staff</span>
                            </button>
                        ) : (
                            <div className="card">
                                <div className="flex items-center justify-between mb-md">
                                    <div className="card-title">New Staff Account</div>
                                    <button
                                        onClick={() => setShowAddForm(false)}
                                        style={{ background: 'none', border: 'none', cursor: 'pointer' }}
                                        aria-label="Close"
                                    >
                                        <X size={18} />
                                    </button>
                                </div>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                                    <div>
                                        <label className="form-label">Full name *</label>
                                        <input
                                            type="text"
                                            className="form-input"
                                            value={newStaff.full_name}
                                            onChange={e => setNewStaff({ ...newStaff, full_name: e.target.value })}
                                            placeholder="e.g. Ahkow"
                                            disabled={creating}
                                        />
                                    </div>
                                    <div>
                                        <label className="form-label">Mobile number *</label>
                                        <div style={{ display: 'flex' }}>
                                            <span className="form-input" style={{ width: 'auto', padding: '0 12px', borderRight: 'none', color: 'var(--color-text-muted)', flexShrink: 0, display: 'flex', alignItems: 'center' }}>
                                                +65
                                            </span>
                                            <input
                                                type="tel"
                                                inputMode="numeric"
                                                maxLength={8}
                                                className="form-input"
                                                style={{ borderLeft: 'none', flex: 1 }}
                                                value={newStaff.phone}
                                                onChange={e => setNewStaff({ ...newStaff, phone: e.target.value.replace(/\D/g, '').slice(0, 8) })}
                                                placeholder="91234567"
                                                disabled={creating}
                                            />
                                        </div>
                                    </div>
                                    <div>
                                        <label className="form-label">Job title</label>
                                        <input
                                            type="text"
                                            className="form-input"
                                            value={newStaff.job_title}
                                            onChange={e => setNewStaff({ ...newStaff, job_title: e.target.value })}
                                            placeholder="e.g. Barista"
                                            disabled={creating}
                                        />
                                    </div>
                                    <div>
                                        <label className="form-label">6-digit PIN *</label>
                                        <input
                                            type="text"
                                            inputMode="numeric"
                                            pattern="\d{6}"
                                            maxLength={6}
                                            className="form-input"
                                            value={newStaff.pin}
                                            onChange={e => setNewStaff({ ...newStaff, pin: e.target.value.replace(/\D/g, '').slice(0, 6) })}
                                            placeholder="123456"
                                            disabled={creating}
                                        />
                                    </div>
                                    <div>
                                        <label className="form-label">Role</label>
                                        <select
                                            className="form-input"
                                            value={newStaff.role}
                                            onChange={e => setNewStaff({ ...newStaff, role: e.target.value as User['role'] })}
                                            disabled={creating}
                                        >
                                            <option value="staff">Staff</option>
                                            <option value="manager">Manager</option>
                                            <option value="part_timer">Part-timer</option>
                                            <option value="owner">Owner</option>
                                        </select>
                                    </div>
                                    <div>
                                        <label className="form-label" htmlFor="new-staff-start">Start date</label>
                                        <input
                                            id="new-staff-start"
                                            type="date"
                                            className="form-input"
                                            value={newStaff.start_date}
                                            onChange={e => setNewStaff({ ...newStaff, start_date: e.target.value })}
                                            disabled={creating}
                                        />
                                        <div className="text-muted" style={{ fontSize: '0.7rem', marginTop: 4 }}>Blank = today. Used to pro-rate their first year&apos;s leave.</div>
                                    </div>
                                    {newStaff.role === 'part_timer' && (
                                        <div>
                                            <label className="form-label">Hourly rate (S$) *</label>
                                            <input
                                                type="number"
                                                min="0"
                                                step="0.50"
                                                className="form-input"
                                                value={newStaff.hourly_rate}
                                                onChange={e => setNewStaff({ ...newStaff, hourly_rate: e.target.value })}
                                                placeholder="e.g. 10"
                                                disabled={creating}
                                            />
                                        </div>
                                    )}
                                    <button
                                        className="btn btn-primary btn-block"
                                        onClick={createStaff}
                                        disabled={creating}
                                    >
                                        {creating ? 'Creating…' : 'Create Account'}
                                    </button>
                                </div>
                            </div>
                        )}
                    </section>

                    {/* Credentials display — shown once after creation or PIN reset */}
                    {createdCreds && (
                        <section className="section animate-in">
                            <div className="card" style={{ border: 'var(--border-width) solid var(--color-primary)' }}>
                                <div className="card-title">Credentials</div>
                                <p className="card-subtitle mb-md">
                                    Share these with {createdCreds.name}. They will not be shown again.
                                </p>
                                <div style={{ fontFamily: 'var(--font-mono-generic)', fontSize: '0.9rem', marginBottom: '0.75rem' }}>
                                    <div><strong>Phone:</strong> {createdCreds.phone}</div>
                                    <div><strong>PIN:</strong> {createdCreds.tempPin}</div>
                                </div>
                                <div style={{ display: 'flex', gap: '0.5rem' }}>
                                    <button className="btn btn-outline" onClick={copyCreds}>
                                        <Copy size={14} /> <span>Copy</span>
                                    </button>
                                    <button className="btn btn-ghost" onClick={() => setCreatedCreds(null)}>
                                        Dismiss
                                    </button>
                                </div>
                            </div>
                        </section>
                    )}

                    {staffLoading ? (
                        <div className="loading">
                            <div className="spinner" />
                        </div>
                    ) : staff.length === 0 ? (
                        <div className="empty-state animate-in">
                            <div className="empty-state-icon">
                                <UserIcon size={48} />
                            </div>
                            <div className="empty-state-title">No staff yet</div>
                            <p>Add your first staff member above</p>
                        </div>
                    ) : (
                        <section className="section animate-in">
                            <input
                                type="search"
                                className="form-input staff-search"
                                aria-label="Search staff by name"
                                placeholder="Search by name"
                                value={search}
                                onChange={e => setSearch(e.target.value)}
                            />
                            {staffSections.map(sec => (
                            <div key={sec.key} className="staff-section">
                            <button
                                type="button"
                                className="staff-section-header"
                                aria-expanded={!collapsed[sec.key]}
                                aria-controls={`staff-section-${sec.key}`}
                                onClick={() => setCollapsed({ ...collapsed, [sec.key]: !collapsed[sec.key] })}
                            >
                                <ChevronDown size={18} aria-hidden="true" className={collapsed[sec.key] ? 'staff-chevron staff-chevron-closed' : 'staff-chevron'} />
                                <span>{sec.title}</span>
                                <span className="badge badge-neutral">{sec.members.length}</span>
                                {sec.key === 'part-time' && notSetCount > 0 && (
                                    <span className="badge badge-neutral">{notSetCount} not set</span>
                                )}
                            </button>
                            <div id={`staff-section-${sec.key}`} hidden={!!collapsed[sec.key]}>
                            {sec.members.length === 0 && <p className="text-muted">No matches</p>}
                            {sec.members.map(member => {
                                const roleBadge = getRoleBadge(member.role);
                                const isMemberOwner = member.role === 'owner';
                                const isCurrentUser = member.id === user?.id;
                                const isDisabled = member.is_active === false;

                                return (
                                    <div
                                        key={member.id}
                                        className="staff-card"
                                        style={{
                                            opacity: updating === member.id ? 0.7 : (isDisabled ? 0.6 : 1),
                                            border: isDisabled ? 'var(--border-width) solid var(--color-status-danger)' : undefined
                                        }}
                                    >
                                        <div className="staff-header">
                                            <div className="staff-avatar" style={{
                                                backgroundColor: isDisabled ? 'var(--color-text-muted)' : undefined
                                            }}>
                                                {getInitials(member.full_name)}
                                            </div>
                                            <div className="staff-info">
                                                <div className="staff-name">
                                                    {member.full_name}
                                                    <span className={`badge ${roleBadge.className}`} style={{ marginLeft: '0.5rem' }}>
                                                        {roleBadge.label}
                                                    </span>
                                                    {isDisabled && (
                                                        <span className="badge" style={{ marginLeft: '0.5rem', backgroundColor: 'var(--color-status-danger)', color: 'var(--color-white)' }}>
                                                            Disabled
                                                        </span>
                                                    )}
                                                    {isCurrentUser && (
                                                        <span className="badge badge-info" style={{ marginLeft: '0.5rem' }}>
                                                            You
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="staff-email">
                                                    {member.phone_e164}
                                                    {member.job_title ? ` · ${member.job_title}` : ''}
                                                </div>

                                                {/* Action Buttons */}
                                                {!isCurrentUser && (
                                                    <div style={{ marginTop: '0.5rem' }}>
                                                        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                                                            <button
                                                                onClick={() => resetPin(member.id, member.full_name)}
                                                                className="btn btn-xs btn-outline"
                                                                style={{ fontSize: '0.7rem' }}
                                                                disabled={!!updating}
                                                            >
                                                                <KeyRound size={12} style={{ marginRight: '4px' }} />
                                                                Reset PIN
                                                            </button>
                                                            <button
                                                                onClick={() => toggleUserStatus(member.id, member.is_active)}
                                                                className={`btn btn-xs ${isDisabled ? 'btn-success' : 'btn-outline'}`}
                                                                style={{ fontSize: '0.7rem' }}
                                                                disabled={!!updating}
                                                            >
                                                                {isDisabled ? (
                                                                    <><UserCheck size={12} style={{ marginRight: '4px' }} />Enable</>
                                                                ) : (
                                                                    <><UserX size={12} style={{ marginRight: '4px' }} />Disable</>
                                                                )}
                                                            </button>
                                                            <button
                                                                onClick={() => removeUser(member.id, member.full_name)}
                                                                className="btn btn-xs"
                                                                style={{ fontSize: '0.7rem', backgroundColor: 'var(--color-status-danger)', color: 'var(--color-white)' }}
                                                                disabled={!!updating}
                                                            >
                                                                <Trash2 size={12} style={{ marginRight: '4px' }} />
                                                                Remove
                                                            </button>
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                            <button
                                                type="button"
                                                id={`staff-toggle-${member.id}`}
                                                className="staff-toggle"
                                                aria-expanded={openId === member.id}
                                                aria-controls={`staff-panel-${member.id}`}
                                                onClick={() => setOpenId(openId === member.id ? null : member.id)}
                                            >
                                                <ChevronDown size={18} aria-hidden="true" className={openId === member.id ? 'staff-chevron' : 'staff-chevron staff-chevron-closed'} />
                                                <span className="sr-only">Details for {member.full_name}</span>
                                            </button>
                                        </div>

                                        <div className="staff-figures">
                                            <span>
                                                <Palmtree size={14} aria-hidden="true" />
                                                <span aria-hidden="true"> Annual </span>
                                                <span className="sr-only">Annual leave remaining: </span>
                                                <strong>{annualRemaining(member)}</strong>
                                            </span>
                                            <span>
                                                <Stethoscope size={14} aria-hidden="true" />
                                                <span aria-hidden="true"> Medical </span>
                                                <span className="sr-only">Medical leave remaining: </span>
                                                <strong>{member.leave ? member.leave.medical.remaining : '-'}</strong>
                                            </span>
                                            <span>
                                                <span aria-hidden="true">Entitlement </span>
                                                <span className="sr-only">Annual then medical entitlement: </span>
                                                <strong>{member.leave?.annualNotSet ? 'Not set' : (member.leave?.annual.entitlement ?? '-')}</strong>
                                                <span> / </span>
                                                <strong>{member.leave?.medical.entitlement ?? '-'}</strong>
                                            </span>
                                            <span>
                                                <span aria-hidden="true">Carried </span>
                                                <span className="sr-only">Carried annual days: </span>
                                                <strong>
                                                    {member.leave && member.leave.annual.carried > 0
                                                        ? carriedText(member.leave.annual.carried, member.leave.annual.carriedExpiresOn)
                                                        : 'none'}
                                                </strong>
                                            </span>
                                        </div>

                                        {/* Hourly rate — part-timers only */}
                                        {member.role === 'part_timer' && (
                                            <div style={{ padding: '0.5rem 0', borderTop: 'var(--border-subtle)' }}>
                                                {editingRate === member.id ? (
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                        <span style={{ fontSize: '0.8rem', color: 'var(--color-gray)' }}>S$</span>
                                                        <input
                                                            type="number"
                                                            value={rateInput}
                                                            onChange={e => setRateInput(e.target.value)}
                                                            min="0"
                                                            step="0.50"
                                                            placeholder="e.g. 10"
                                                            autoFocus
                                                            style={{ width: 80, border: 'var(--border-width-thin) solid var(--color-black)', padding: '3px 6px', fontSize: '0.85rem', borderRadius: 'var(--radius-md)' }}
                                                        />
                                                        <span style={{ fontSize: '0.8rem', color: 'var(--color-gray)' }}>/hr</span>
                                                        <button onClick={() => saveHourlyRate(member.id)} className="btn btn-xs btn-primary" disabled={!!updating}>Save</button>
                                                        <button onClick={() => setEditingRate(null)} className="btn btn-xs btn-outline">Cancel</button>
                                                    </div>
                                                ) : (
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem' }}>
                                                        <span style={{ color: 'var(--color-gray)' }}>Hourly Rate:</span>
                                                        <span style={{ fontWeight: 'var(--font-weight-semibold)' }}>
                                                            {member.hourly_rate ? `S$${member.hourly_rate}/hr` : 'Not set'}
                                                        </span>
                                                        <button
                                                            onClick={() => { setRateInput(member.hourly_rate?.toString() ?? ''); setEditingRate(member.id); }}
                                                            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-primary)', fontSize: '0.8rem', textDecoration: 'underline', padding: 0 }}
                                                            disabled={!!updating}
                                                        >
                                                            {member.hourly_rate ? 'Edit' : 'Set rate'}
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        )}

                                        {openId === member.id && (
                                        <div id={`staff-panel-${member.id}`} className="staff-details" role="group" aria-label={`Details for ${member.full_name}`}>
                                        {!isCurrentUser && (
                                            <div className="staff-details-roles">
                                                        {!isMemberOwner && (
                                                            <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.4rem', flexWrap: 'wrap' }}>
                                                                <button
                                                                    onClick={() => updateRole(member.id, 'staff')}
                                                                    disabled={member.role === 'staff' || !!updating}
                                                                    className={`btn btn-xs ${member.role === 'staff' ? 'btn-ghost' : 'btn-outline'}`}
                                                                    style={{ fontSize: '0.7rem' }}
                                                                >
                                                                    Staff
                                                                </button>
                                                                <button
                                                                    onClick={() => updateRole(member.id, 'manager')}
                                                                    disabled={member.role === 'manager' || !!updating}
                                                                    className={`btn btn-xs ${member.role === 'manager' ? 'btn-ghost' : 'btn-outline'}`}
                                                                    style={{ fontSize: '0.7rem' }}
                                                                >
                                                                    Manager
                                                                </button>
                                                                <button
                                                                    onClick={() => updateRole(member.id, 'part_timer')}
                                                                    disabled={member.role === 'part_timer' || !!updating}
                                                                    className={`btn btn-xs ${member.role === 'part_timer' ? 'btn-ghost' : 'btn-outline'}`}
                                                                    style={{ fontSize: '0.7rem' }}
                                                                >
                                                                    Part-timer
                                                                </button>
                                                                <button
                                                                    onClick={() => updateRole(member.id, 'owner')}
                                                                    disabled={member.role === 'owner' || !!updating}
                                                                    className={`btn btn-xs ${member.role === 'owner' ? 'btn-ghost' : 'btn-outline'}`}
                                                                    style={{ fontSize: '0.7rem' }}
                                                                >
                                                                    Owner
                                                                </button>
                                                            </div>
                                                        )}
                                            </div>
                                        )}
                                        <div className="balance-controls">
                                            <div className="balance-control">
                                                <div className="balance-label">
                                                    <Palmtree size={14} style={{ marginRight: '4px', verticalAlign: 'middle' }} />
                                                    Annual Leave
                                                </div>
                                                <div className="balance-input-group">
                                                    <button
                                                        className="balance-btn"
                                                        aria-label="Subtract one day of annual leave"
                                                        onClick={() => updateBalance(member.id, 'annual', -1)}
                                                        disabled={!!updating}
                                                    >
                                                        <Minus size={16} />
                                                    </button>
                                                    <div className="balance-value">{annualRemaining(member)}</div>
                                                    <button
                                                        className="balance-btn"
                                                        aria-label="Add one day of annual leave"
                                                        onClick={() => updateBalance(member.id, 'annual', 1)}
                                                        disabled={!!updating}
                                                    >
                                                        <Plus size={16} />
                                                    </button>
                                                </div>
                                            </div>

                                            <div className="balance-control">
                                                <div className="balance-label">
                                                    <Stethoscope size={14} style={{ marginRight: '4px', verticalAlign: 'middle' }} />
                                                    Medical Leave
                                                </div>
                                                <div className="balance-input-group">
                                                    <button
                                                        className="balance-btn"
                                                        aria-label="Subtract one day of medical leave"
                                                        onClick={() => updateBalance(member.id, 'medical', -1)}
                                                        disabled={!!updating}
                                                    >
                                                        <Minus size={16} />
                                                    </button>
                                                    <div className="balance-value">{member.leave ? member.leave.medical.remaining : '-'}</div>
                                                    <button
                                                        className="balance-btn"
                                                        aria-label="Add one day of medical leave"
                                                        onClick={() => updateBalance(member.id, 'medical', 1)}
                                                        disabled={!!updating}
                                                    >
                                                        <Plus size={16} />
                                                    </button>
                                                </div>
                                            </div>
                                        </div>
                                        <div className="text-muted" style={{ fontSize: '0.85rem', marginTop: '0.5rem' }}>
                                            Special leave taken this year: {member.special_leave_days_this_year ?? 0} day{(member.special_leave_days_this_year ?? 0) === 1 ? '' : 's'}
                                        </div>
                                        <div className="text-muted" style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>
                                            The - and + buttons add or subtract one day for {member.leave?.year ?? 'this year'}. Remaining can go below zero.
                                        </div>
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.75rem' }}>
                                            <TermField
                                                key={`${member.id}-start-${member.start_date ?? ''}`}
                                                label="Start date"
                                                type="date"
                                                value={member.start_date ?? ''}
                                                hint="Blank = joined before 2026"
                                                disabled={!!updating}
                                                onSave={v => saveTerms(member.id, { start_date: v || null })}
                                            />
                                            <TermField
                                                key={`${member.id}-annual-${member.annual_entitlement ?? ''}`}
                                                label="Annual entitlement"
                                                type="number"
                                                value={member.annual_entitlement == null ? '' : String(member.annual_entitlement)}
                                                hint={member.role === 'part_timer' ? 'Part-timers have no default' : `Blank = café default (${member.default_annual_entitlement ?? '-'})`}
                                                disabled={!!updating}
                                                onSave={v => saveTerms(member.id, { annual_entitlement: v === '' ? null : Number(v) })}
                                            />
                                            <TermField
                                                key={`${member.id}-medical-${member.medical_entitlement ?? ''}`}
                                                label="Medical entitlement"
                                                type="number"
                                                value={member.medical_entitlement == null ? '' : String(member.medical_entitlement)}
                                                hint={`Blank = café default (${member.default_medical_entitlement ?? '-'})`}
                                                disabled={!!updating}
                                                onSave={v => saveTerms(member.id, { medical_entitlement: v === '' ? null : Number(v) })}
                                            />
                                        </div>
                                        </div>
                                        )}

                                        <div style={{ padding: '0.5rem 0', borderTop: 'var(--border-subtle)', marginTop: '0.5rem' }}>
                                            {editingCap === member.id ? (
                                                <div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                        <Receipt size={14} />
                                                        <span style={{ fontSize: '0.8rem', color: 'var(--color-gray)' }}>S$</span>
                                                        <input
                                                            type="text"
                                                            inputMode="decimal"
                                                            value={capInput}
                                                            onChange={e => setCapInput(e.target.value)}
                                                            placeholder="e.g. 300"
                                                            autoFocus
                                                            style={{ width: 90, border: 'var(--border-width-thin) solid var(--color-black)', padding: '3px 6px', fontSize: '0.85rem', borderRadius: 'var(--radius-md)' }}
                                                        />
                                                        <button onClick={() => saveClaimCap(member.id)} className="btn btn-xs btn-primary" disabled={!!updating}>Save</button>
                                                        <button onClick={() => setEditingCap(null)} className="btn btn-xs btn-outline">Cancel</button>
                                                    </div>
                                                    <div className="text-muted" style={{ fontSize: '0.75rem', marginTop: '0.25rem' }}>Replaces the remaining balance; it does not add to it. Set the yearly allowance here each January.</div>
                                                </div>
                                            ) : (
                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem' }}>
                                                    <Receipt size={14} />
                                                    <span style={{ color: 'var(--color-gray)' }}>Remaining claim balance:</span>
                                                    <span style={{ fontWeight: 'var(--font-weight-semibold)' }}>S${member.medical_claim_balance.toFixed(2)}</span>
                                                    <button
                                                        onClick={() => { setCapInput(member.medical_claim_balance.toFixed(2)); setEditingCap(member.id); }}
                                                        style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-primary)', fontSize: '0.8rem', textDecoration: 'underline', padding: 0 }}
                                                        disabled={!!updating}
                                                    >
                                                        Edit
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                            </div>
                            </div>
                            ))}
                        </section>
                    )}

                    <button
                        className="btn btn-ghost btn-block mt-lg"
                        onClick={() => router.push(`/c/${slug}/admin`)}
                    >
                        <ArrowLeft size={18} />
                        <span>Back to Admin</span>
                    </button>
                </div>
            </main>
            <BottomNav />

            {resetPinModal && (
                <div
                    style={{ position: 'fixed', inset: 0, background: 'var(--color-overlay-scrim-medium)', display: 'flex', alignItems: 'flex-end', zIndex: 200 }}
                    onClick={() => setResetPinModal(null)}
                >
                    <div
                        style={{ background: 'var(--color-bg)', width: '100%', borderTop: 'var(--border-width-heavy) solid var(--color-border)', padding: 'var(--spacing-lg)', paddingBottom: 'calc(var(--spacing-lg) + env(safe-area-inset-bottom, 0px))' }}
                        onClick={e => e.stopPropagation()}
                    >
                        <h3 style={{ fontFamily: 'var(--font-heading)', fontSize: '1.1rem', textTransform: 'var(--text-transform-heading)', letterSpacing: 'var(--letter-spacing-wide)', marginBottom: '0.25rem' }}>
                            Set New PIN
                        </h3>
                        <p style={{ fontSize: '0.85rem', color: 'var(--color-text-muted)', marginBottom: '1rem' }}>
                            Setting PIN for <strong>{resetPinModal.userName}</strong>. Their current PIN will stop working immediately.
                        </p>
                        <label className="form-label">New 6-digit PIN</label>
                        <input
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            className="form-input"
                            value={resetPinValue}
                            onChange={e => setResetPinValue(e.target.value.replace(/\D/g, '').slice(0, 6))}
                            placeholder="123456"
                            autoFocus
                            style={{ marginBottom: '1rem' }}
                        />
                        <div style={{ display: 'flex', gap: '0.75rem' }}>
                            <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => setResetPinModal(null)}>
                                Cancel
                            </button>
                            <button
                                className="btn btn-primary"
                                style={{ flex: 1 }}
                                onClick={confirmResetPin}
                                disabled={resetPinValue.length !== 6}
                            >
                                Set PIN &amp; Share
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}

/** A labelled input with its own Save button, so a half-typed value is never sent. */
function TermField({ label, type, value, hint, disabled, onSave }: {
    label: string;
    type: 'date' | 'number';
    value: string;
    hint: string;
    disabled: boolean;
    onSave: (value: string) => void;
}) {
    const [draft, setDraft] = useState(value);
    return (
        <div>
            <label className="form-label" style={{ fontSize: '0.8rem' }}>{label}</label>
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                    type={type}
                    className="form-input"
                    style={{ flex: '1 1 8rem', minWidth: 0, maxWidth: '12rem' }}
                    value={draft}
                    min={type === 'number' ? 0 : undefined}
                    max={type === 'number' ? 365 : undefined}
                    step={type === 'number' ? 1 : undefined}
                    onChange={e => setDraft(e.target.value)}
                />
                <button className="btn btn-xs btn-primary" disabled={disabled || draft === value} onClick={() => onSave(draft)}>Save</button>
            </div>
            <div className="text-muted" style={{ fontSize: '0.7rem' }}>{hint}</div>
        </div>
    );
}
