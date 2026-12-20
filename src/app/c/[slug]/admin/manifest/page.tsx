'use client';

import Header from '@/components/Header';
import BottomNav from '@/components/BottomNav';
import { ArrowLeft, Save, Loader2, AlertTriangle } from 'lucide-react';
import { useRouter, useParams } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { useEffect, useState, useCallback } from 'react';
import { User } from '@/lib/database.types';
import { useToast } from '@/context/ToastContext';

async function jsonOrError(res: Response): Promise<unknown> {
    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = (body && typeof body === 'object' && 'error' in body && typeof (body as { error: unknown }).error === 'string')
            ? (body as { error: string }).error
            : `Request failed (${res.status})`;
        throw new Error(msg);
    }
    return res.json();
}

export default function StaffManifestPage() {
    const { user, profile, loading } = useAuth();
    const router = useRouter();
    const { slug } = useParams<{ slug: string }>();
    const toast = useToast();

    const [staff, setStaff] = useState<User[]>([]);
    // Days to add (positive) or subtract (negative) per person; the server applies the difference to this year.
    const [edits, setEdits] = useState<Record<string, { annual?: number; medical?: number }>>({});
    const [loadingData, setLoadingData] = useState(true);
    const [saving, setSaving] = useState<string | null>(null);

    const isOwner = profile?.role === 'owner';

    const fetchStaff = useCallback(async () => {
        try {
            const data = await jsonOrError(await fetch('/api/profiles')) as { users: User[] };
            const active = (data.users ?? []).filter(u => u.is_active);
            setStaff(active);
        } catch (err: unknown) {
            toast(`Error fetching staff: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error');
        } finally {
            setLoadingData(false);
        }
    }, [toast]);

    useEffect(() => {
        if (loading) return;
        if (!user) { router.push('/login'); return; }
        if (profile && !isOwner) { router.push(`/c/${slug}/admin`); return; }
        if (isOwner) fetchStaff();
    }, [loading, user, profile, isOwner, fetchStaff, router]);

    const handleInputChange = (userId: string, field: 'annual' | 'medical', value: string) => {
        // Kept as typed (2.5 stays 2.5): the server refuses a fraction with a message instead of this page quietly rounding it.
        const numValue = Number(value) || 0;
        setEdits(prev => ({
            ...prev,
            [userId]: {
                ...prev[userId],
                [field]: numValue
            }
        }));
    };

    const hasChanges = (userId: string) => !!edits[userId] && (edits[userId].annual !== 0 || edits[userId].medical !== 0) && (!!edits[userId].annual || !!edits[userId].medical);

    const saveChanges = async (userId: string) => {
        const userEdits = edits[userId];
        if (!userEdits) return;
        const body: Record<string, number> = {};
        if (userEdits.annual) body.annual_leave_adjustment = userEdits.annual;
        if (userEdits.medical) body.medical_leave_adjustment = userEdits.medical;
        if (Object.keys(body).length === 0) return;

        setSaving(userId);
        try {
            await jsonOrError(await fetch(`/api/admin/users/${userId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            }));
            await fetchStaff();
            setEdits(prev => {
                const next = { ...prev };
                delete next[userId];
                return next;
            });
        } catch (err: unknown) {
            toast(`Failed to save changes: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error');
        } finally {
            setSaving(null);
        }
    };

    if (loading || !profile || !isOwner) {
        return <div className="loading"><div className="spinner" /></div>;
    }

    return (
        <>
            <Header />
            <main className="page">
                <div className="container">
                    <section className="page-header animate-in">
                        <h1 className="page-title">Leave balances</h1>
                        <p className="page-subtitle">Add or subtract days from this year&apos;s leave. Remaining can go below zero.</p>
                    </section>

                    {loadingData ? (
                        <div className="loading"><div className="spinner" /></div>
                    ) : (
                        <div className="animate-in">
                            <div style={{
                                display: 'grid',
                                gridTemplateColumns: '2fr 1fr 1fr 0.5fr',
                                gap: 'var(--space-sm)',
                                borderBottom: 'var(--border-strong)',
                                paddingBottom: 'var(--space-sm)',
                                marginBottom: 'var(--space-sm)',
                                fontFamily: 'var(--font-heading)',
                                fontSize: '0.8rem',
                                letterSpacing: 'var(--letter-spacing-label)'
                            }}>
                                <div>Staff</div>
                                <div style={{ textAlign: 'center' }}>Annual</div>
                                <div style={{ textAlign: 'center' }}>Medical</div>
                                <div style={{ textAlign: 'center' }}>Save</div>
                            </div>

                            {staff.map(member => {
                                const localEdit = edits[member.id];
                                const annual = localEdit?.annual ?? 0;
                                const medical = localEdit?.medical ?? 0;
                                const isDirty = hasChanges(member.id);
                                const isSaving = saving === member.id;

                                return (
                                    <div key={member.id} style={{
                                        display: 'grid',
                                        gridTemplateColumns: '2fr 1fr 1fr 0.5fr',
                                        gap: 'var(--space-sm)',
                                        alignItems: 'center',
                                        background: isDirty ? 'var(--color-bg-alt)' : 'transparent',
                                        padding: 'var(--space-sm) 0',
                                        borderBottom: 'var(--border-subtle)'
                                    }}>
                                        <div>
                                            <div style={{ fontWeight: 'var(--font-weight-bold)', fontFamily: 'var(--font-heading)', textTransform: 'var(--text-transform-heading)' }}>
                                                {member.full_name}
                                            </div>
                                            <div style={{ fontSize: '0.7rem', color: 'var(--color-text-muted)', fontFamily: 'var(--font-mono)' }}>
                                                {member.role}
                                            </div>
                                            <div style={{ fontSize: '0.7rem', color: 'var(--color-text-muted)' }}>
                                                Left: annual {member.annual_leave_balance}, medical {member.medical_leave_balance}
                                            </div>
                                        </div>

                                        <div style={{ padding: '0 4px' }}>
                                            <input
                                                type="number"
                                                className="form-input"
                                                style={{
                                                    padding: '4px',
                                                    textAlign: 'center',
                                                    height: '36px',
                                                    background: localEdit?.annual !== undefined ? 'var(--color-white)' : 'transparent',
                                                    fontWeight: 'var(--font-weight-bold)',
                                                    color: 'var(--color-black)'
                                                }}
                                                aria-label={`Days to add or subtract from annual leave for ${member.full_name}`}
                                                placeholder="+/- days"
                                                min={-365}
                                                max={365}
                                                value={localEdit?.annual === undefined ? '' : annual}
                                                onChange={(e) => handleInputChange(member.id, 'annual', e.target.value)}
                                            />
                                        </div>

                                        <div style={{ padding: '0 4px' }}>
                                            <input
                                                type="number"
                                                className="form-input"
                                                style={{
                                                    padding: '4px',
                                                    textAlign: 'center',
                                                    height: '36px',
                                                    background: localEdit?.medical !== undefined ? 'var(--color-white)' : 'transparent',
                                                    fontWeight: 'var(--font-weight-bold)',
                                                    color: 'var(--color-black)'
                                                }}
                                                aria-label={`Days to add or subtract from medical leave for ${member.full_name}`}
                                                placeholder="+/- days"
                                                min={-365}
                                                max={365}
                                                value={localEdit?.medical === undefined ? '' : medical}
                                                onChange={(e) => handleInputChange(member.id, 'medical', e.target.value)}
                                            />
                                        </div>

                                        <div style={{ display: 'flex', justifyContent: 'center' }}>
                                            {isDirty && (
                                                <button
                                                    onClick={() => saveChanges(member.id)}
                                                    disabled={isSaving}
                                                    className="btn btn-primary"
                                                    style={{
                                                        padding: '6px 12px',
                                                        fontSize: '0.75rem',
                                                        height: '36px',
                                                        minWidth: '60px'
                                                    }}
                                                >
                                                    {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}

                    <div style={{ marginTop: 'var(--space-xl)', borderTop: 'var(--border-strong)', paddingTop: 'var(--space-md)' }}>
                        <div className="flex items-center gap-sm text-muted" style={{ fontSize: '0.8rem' }}>
                            <AlertTriangle size={16} />
                            <span>Changes are saved immediately per row.</span>
                        </div>
                    </div>

                    <button
                        className="btn btn-ghost btn-block mt-lg"
                        onClick={() => router.push(`/c/${slug}/admin`)}
                    >
                        <ArrowLeft size={18} />
                        <span>Back to owner tools</span>
                    </button>
                </div>
            </main>
            <BottomNav />
        </>
    );
}
