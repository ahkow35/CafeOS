'use client';

import { useEffect, useState, useCallback } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import Header from '@/components/Header';
import BottomNav from '@/components/BottomNav';
import { ArrowLeft, Plus } from 'lucide-react';
import { useToast } from '@/context/ToastContext';

interface SpecialLeaveType {
    id: string;
    name: string;
    active: boolean;
}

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

export default function AdminSettingsPage() {
    const { user, profile, loading: authLoading } = useAuth();
    const router = useRouter();
    const { slug } = useParams<{ slug: string }>();
    const toast = useToast();

    const [types, setTypes] = useState<SpecialLeaveType[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [newName, setNewName] = useState('');
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editName, setEditName] = useState('');

    const [rules, setRules] = useState<{ annual: string; medical: string; carry: string } | null>(null);
    const [savedRules, setSavedRules] = useState<{ annual: string; medical: string; carry: string } | null>(null);
    const [savingRules, setSavingRules] = useState(false);

    const isOwner = profile?.role === 'owner';

    const loadRules = useCallback(async () => {
        try {
            const { rules: r } = await jsonOrError(await fetch('/api/admin/leave-rules', { cache: 'no-store' })) as { rules: {
                default_annual_entitlement: number; default_medical_entitlement: number; carry_forward_months: number;
            } };
            const v = { annual: String(r.default_annual_entitlement), medical: String(r.default_medical_entitlement), carry: String(r.carry_forward_months) };
            setRules(v);
            setSavedRules(v);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to load leave rules');
        }
    }, []);

    const saveRules = async () => {
        if (!rules || !savedRules) return;
        const whole = (v: string, max: number) => /^\d+$/.test(v.trim()) && Number(v) <= max;
        if (!whole(rules.annual, 365) || !whole(rules.medical, 365) || !whole(rules.carry, 12)) {
            toast('Enter whole numbers: 0 to 365 days for leave, 0 to 12 months for carry-forward.', 'error');
            return;
        }
        const body: Record<string, number> = {};
        if (rules.annual !== savedRules.annual) body.default_annual_entitlement = Number(rules.annual);
        if (rules.medical !== savedRules.medical) body.default_medical_entitlement = Number(rules.medical);
        if (rules.carry !== savedRules.carry) body.carry_forward_months = Number(rules.carry);
        if (Object.keys(body).length === 0) return;
        setSavingRules(true);
        try {
            await jsonOrError(await fetch('/api/admin/leave-rules', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            }));
            toast('Leave rules saved', 'success');
            await loadRules();
        } catch (err) {
            toast(err instanceof Error ? err.message : 'Failed to save leave rules', 'error');
        } finally {
            setSavingRules(false);
        }
    };

    const load = useCallback(async () => {
        try {
            setLoading(true);
            setError(null);
            const data = await jsonOrError(await fetch('/api/admin/special-leave-types', { cache: 'no-store' })) as { types: SpecialLeaveType[] };
            setTypes(data.types);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to load leave types');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (authLoading) return;
        if (!user) { router.push('/login'); return; }
        if (profile && !isOwner) { router.push(`/c/${slug}/admin`); return; }
        if (isOwner) { load(); loadRules(); }
    }, [user, profile, authLoading, isOwner, load, loadRules, router, slug]);

    const send = async (url: string, method: string, body: Record<string, unknown>, success: string) => {
        setBusy(true);
        try {
            await jsonOrError(await fetch(url, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            }));
            toast(success, 'success');
            await load();
            return true;
        } catch (err) {
            toast(err instanceof Error ? err.message : 'Something went wrong', 'error');
            return false;
        } finally {
            setBusy(false);
        }
    };

    const addType = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!newName.trim()) return;
        if (await send('/api/admin/special-leave-types', 'POST', { name: newName }, 'Leave type added')) setNewName('');
    };

    const saveRename = async (id: string) => {
        if (await send(`/api/admin/special-leave-types/${id}`, 'PATCH', { name: editName }, 'Leave type renamed')) setEditingId(null);
    };

    const retire = async (t: SpecialLeaveType) => {
        if (!confirm(`Retire "${t.name}"? Staff will no longer be able to pick it. Requests that already use it keep the name.`)) return;
        await send(`/api/admin/special-leave-types/${t.id}`, 'PATCH', { active: false }, 'Leave type retired');
    };

    if (authLoading || !user || !profile || !isOwner) {
        return (
            <div className="loading" style={{ minHeight: '100vh' }}>
                <div className="spinner" />
            </div>
        );
    }

    const active = types.filter(t => t.active);
    const retired = types.filter(t => !t.active);

    return (
        <>
            <Header />
            <main className="page">
                <div className="container">
                    <section className="page-header animate-in">
                        <h1 className="page-title">Café Settings</h1>
                        <p className="page-subtitle">Leave rules and special leave types</p>
                    </section>

                    {error && (
                        <div className="form-error mb-md">
                            {error} <button className="text-button" onClick={load}>Retry</button>
                        </div>
                    )}

                    <section className="section animate-in">
                        <h2 className="section-title"><span>Leave rules</span></h2>
                        <p className="text-muted mb-md" style={{ fontSize: '0.85rem' }}>
                            Yearly days for each person unless you set their own number on the staff page. Part-timers have no default annual leave.
                            A change applies to this year and later; years already past keep what they had. Carry-forward lets unused annual days from last year be used until the end of the month you choose (0 turns it off).
                        </p>
                        {rules && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                                <div>
                                    <label className="form-label" htmlFor="rule-annual">Default annual leave (days, 0 to 365)</label>
                                    <input id="rule-annual" type="number" min={0} max={365} step={1} className="form-input" value={rules.annual} onChange={e => setRules({ ...rules, annual: e.target.value })} disabled={savingRules} />
                                </div>
                                <div>
                                    <label className="form-label" htmlFor="rule-medical">Default medical leave (days, 0 to 365)</label>
                                    <input id="rule-medical" type="number" min={0} max={365} step={1} className="form-input" value={rules.medical} onChange={e => setRules({ ...rules, medical: e.target.value })} disabled={savingRules} />
                                </div>
                                <div>
                                    <label className="form-label" htmlFor="rule-carry">Carry-forward months (0 to 12, 0 = off)</label>
                                    <input id="rule-carry" type="number" min={0} max={12} step={1} className="form-input" value={rules.carry} onChange={e => setRules({ ...rules, carry: e.target.value })} disabled={savingRules} />
                                </div>
                                <button className="btn btn-primary btn-block" onClick={saveRules} disabled={savingRules || JSON.stringify(rules) === JSON.stringify(savedRules)}>
                                    {savingRules ? 'Saving…' : 'Save leave rules'}
                                </button>
                            </div>
                        )}
                    </section>

                    <section className="section animate-in">
                        <h2 className="section-title"><span>Special leave types</span></h2>
                        <p className="text-muted mb-md" style={{ fontSize: '0.85rem' }}>
                            Staff pick one of these when they apply for special leave. It uses no leave balance and needs a supporting document.
                        </p>

                        {loading ? (
                            <div className="loading"><div className="spinner" /></div>
                        ) : (
                            <>
                                {active.length === 0 && (
                                    <p className="text-muted mb-md">No active types. Staff cannot apply for special leave until you add one.</p>
                                )}
                                {active.map(t => (
                                    <div key={t.id} className="card mb-md">
                                        {editingId === t.id ? (
                                            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                                                <input
                                                    className="form-input"
                                                    aria-label="Type name"
                                                    value={editName}
                                                    maxLength={60}
                                                    onChange={e => setEditName(e.target.value)}
                                                    style={{ flex: 1, minWidth: 140 }}
                                                    autoFocus
                                                />
                                                <button className="btn btn-xs btn-primary" onClick={() => saveRename(t.id)} disabled={busy || !editName.trim()}>Save</button>
                                                <button className="btn btn-xs btn-outline" onClick={() => setEditingId(null)} disabled={busy}>Cancel</button>
                                            </div>
                                        ) : (
                                            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                                                <div className="card-title" style={{ flex: 1 }}>{t.name}</div>
                                                <button className="btn btn-xs btn-outline" onClick={() => { setEditingId(t.id); setEditName(t.name); }} disabled={busy}>Rename</button>
                                                <button className="btn btn-xs btn-outline" onClick={() => retire(t)} disabled={busy}>Retire</button>
                                            </div>
                                        )}
                                    </div>
                                ))}

                                <form onSubmit={addType} style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                                    <input
                                        className="form-input"
                                        aria-label="New type name"
                                        placeholder="e.g. Marriage"
                                        value={newName}
                                        maxLength={60}
                                        onChange={e => setNewName(e.target.value)}
                                        style={{ flex: 1, minWidth: 140 }}
                                    />
                                    <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !newName.trim()}>
                                        <Plus size={16} /><span>Add type</span>
                                    </button>
                                </form>

                                {retired.length > 0 && (
                                    <div className="mt-lg">
                                        <div className="text-muted mb-sm" style={{ fontSize: '0.8rem' }}>Retired (still shown on old requests)</div>
                                        {retired.map(t => (
                                            <div key={t.id} className="text-muted" style={{ fontSize: '0.9rem', padding: '0.25rem 0' }}>{t.name}</div>
                                        ))}
                                    </div>
                                )}
                            </>
                        )}
                    </section>

                    <button className="btn btn-ghost btn-block mt-lg" onClick={() => router.push(`/c/${slug}/admin`)}>
                        <ArrowLeft size={18} /><span>Back to Admin</span>
                    </button>
                </div>
            </main>
            <BottomNav />
        </>
    );
}
