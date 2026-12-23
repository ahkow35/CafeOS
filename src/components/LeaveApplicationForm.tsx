'use client';

import { useState, useRef, useEffect } from 'react';
import { useRouter, useSearchParams, useParams } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { Upload, FileText } from 'lucide-react';
import { useLeaveFigures, carriedText } from '@/lib/useLeaveFigures';
import { entitlementNotOpenYet } from '@/lib/leaveRules';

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

export default function LeaveApplicationForm() {
    const { user, refreshProfile } = useAuth();
    const router = useRouter();
    const searchParams = useSearchParams();
    const { slug } = useParams<{ slug: string }>();

    const endDateRef = useRef<HTMLInputElement>(null);
    const reasonRef = useRef<HTMLTextAreaElement>(null);

    const [leaveType, setLeaveType] = useState<'annual' | 'medical' | 'special'>(() => {
        const t = searchParams.get('type');
        return t === 'annual' || t === 'medical' || t === 'special' ? t : 'annual';
    });
    const [specialTypes, setSpecialTypes] = useState<{ id: string; name: string }[] | null>(null);
    const [specialTypeId, setSpecialTypeId] = useState('');
    const [startDate, setStartDate] = useState('');
    const [endDate, setEndDate] = useState('');
    const [reason, setReason] = useState('');
    const [file, setFile] = useState<File | null>(null);
    const [error, setError] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [uploading, setUploading] = useState(false);

    // The café's active special leave types, for the picker. Only fetched once special leave is chosen.
    useEffect(() => {
        if (leaveType !== 'special' || specialTypes !== null) return;
        let cancelled = false;
        (async () => {
            try {
                const data = await jsonOrError(await fetch('/api/special-leave-types')) as { types: { id: string; name: string }[] };
                if (!cancelled) setSpecialTypes(data.types);
            } catch {
                if (!cancelled) { setSpecialTypes([]); setError('Could not load the special leave types. Please try again.'); }
            }
        })();
        return () => { cancelled = true; };
    }, [leaveType, specialTypes]);

    const calculateDays = () => {
        if (!startDate || !endDate) return 0;
        const start = new Date(startDate + 'T12:00:00');
        const end = new Date(endDate + 'T12:00:00');
        if (end < start) return 0;
        let days = 0;
        const current = new Date(start);
        while (current <= end) {
            days++;
            current.setDate(current.getDate() + 1);
        }
        return days;
    };

    const daysRequested = calculateDays();

    // The figures come from the server for the chosen start date (own-year Remaining plus carried days still
    // usable on that date). The server checks the same figures on submit and is the authority.
    const [figuresDate, setFiguresDate] = useState('');
    const { data: reply, error: figuresError } = useLeaveFigures(figuresDate);
    // Figures are shown and used only while they answer for the date now chosen: a reply for an older date (or none yet,
    // or a failed fetch for the new date) is never displayed and never lets a request through.
    const figuresCurrent = !!reply && reply.forDate === figuresDate;
    const figures = figuresCurrent ? reply.figures : undefined;
    const today = reply?.today ?? new Date().toISOString().split('T')[0];
    const fallbackYear = Number(today.slice(0, 4));
    const yearStart = reply?.range.min ?? `${Math.max(2026, fallbackYear - 1)}-01-01`;
    const yearEnd = reply?.range.max ?? `${fallbackYear + 1}-12-31`;
    const inRange = (d: string) => d >= yearStart && d <= yearEnd;

    // Special leave has no balance and no cap. A figure for a different date than the one chosen is not used to block.
    const hasBalance = leaveType !== 'special';
    const forChosenDate = figuresCurrent && !!startDate && figuresDate === startDate;
    const kindFigures = figures ? (leaveType === 'annual' ? figures.annual : figures.medical) : undefined;
    // Next year's entitlement opens on its 1 January. Until then annual leave can use only the days carried from this
    // year (known once the figures for the chosen date are in); with none, and for medical leave, it is refused.
    const closedYear = hasBalance && !!startDate ? entitlementNotOpenYet(startDate, today) : null;
    const carriedOnly = !!closedYear && leaveType === 'annual' && forChosenDate && !!kindFigures && kindFigures.carried > 0;
    // What can be booked for the chosen date (shown on the cards for every leave type): only carried days while its year is closed.
    const yearClosed = !!entitlementNotOpenYet(startDate || today, today);
    const bookable = (f: { carried: number; available: number }) => (yearClosed ? f.carried : f.available);
    const notOpenYet = closedYear && !carriedOnly && (leaveType === 'medical' || forChosenDate) ? closedYear : null;
    // Waiting for the figures of the chosen start date (still loading, or the fetch failed): submitting is held back.
    const checkingBalance = hasBalance && !!startDate && inRange(startDate) && !forChosenDate && !notOpenYet;
    const availableBalance = Math.max(0, kindFigures ? bookable(kindFigures) : 0);
    const overBalance = hasBalance && forChosenDate && !notOpenYet && daysRequested > availableBalance;
    const isRetrospective = !!startDate && startDate < today;

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError('');

        if (!user?.id) {
            setError('Your session has expired. Please log out and log in again.');
            return;
        }

        if (!startDate || !endDate) {
            setError('Please select both start and end dates');
            return;
        }

        if (daysRequested === 0) {
            setError('End date must be after start date');
            return;
        }

        if (!inRange(startDate) || !inRange(endDate)) {
            setError(`Leave dates must fall between ${yearStart} and ${yearEnd}.`);
            return;
        }

        if (notOpenYet) {
            setError(notOpenYet);
            return;
        }

        if (checkingBalance) {
            setError('Still checking your leave balance for that start date. Please try again in a moment.');
            return;
        }

        if (overBalance) {
            setError(
                `Insufficient ${leaveType === 'annual' ? 'annual' : 'medical'} leave balance. ` +
                `You requested ${daysRequested} day${daysRequested !== 1 ? 's' : ''} but only have ` +
                `${availableBalance} day${availableBalance !== 1 ? 's' : ''} remaining.`
            );
            return;
        }

        if (leaveType === 'medical') {
            if (!reason.trim()) {
                setError('Please provide a reason for medical leave');
                return;
            }
            if (!file) {
                setError('Please upload a Medical Certificate (MC)');
                return;
            }
        }

        if (leaveType === 'special') {
            if (!specialTypeId) {
                setError('Please choose a special leave type');
                return;
            }
            if (!file) {
                setError('Please upload a supporting document');
                return;
            }
        }

        setSubmitting(true);
        let attachmentUrl: string | null = null;

        if ((leaveType === 'medical' || leaveType === 'special') && file) {
            setUploading(true);
            try {
                const form = new FormData();
                form.append('file', file);
                const data = await jsonOrError(await fetch(leaveType === 'special' ? '/api/uploads/special-leave' : '/api/uploads/medical-cert', {
                    method: 'POST',
                    body: form,
                })) as { url: string };
                attachmentUrl = data.url;
            } catch (err: unknown) {
                const errorMessage = err instanceof Error ? err.message : 'Upload failed';
                setError(`Upload failed: ${errorMessage}`);
                setSubmitting(false);
                setUploading(false);
                return;
            }
            setUploading(false);
        }

        try {
            await jsonOrError(await fetch('/api/leave-requests', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    leave_type: leaveType,
                    start_date: startDate,
                    end_date: endDate,
                    reason: leaveType === 'medical' ? reason : null,
                    attachment_url: attachmentUrl,
                    special_leave_type_id: leaveType === 'special' ? specialTypeId : undefined,
                }),
            }));

            await refreshProfile();
            router.push(`/c/${slug}/leave`);
        } catch (err: unknown) {
            const errorMessage = err instanceof Error ? err.message : 'Something went wrong. Please try again.';
            setError(errorMessage);
            setSubmitting(false);
        }
    };

    return (
        <main className="page" style={{ overflowX: 'hidden' }}>
            <div className="container">
                <section className="page-header animate-in">
                    <h1 className="page-title">Apply for Leave</h1>
                    <p className="page-subtitle">Submit your time off request</p>
                </section>

                <form onSubmit={handleSubmit} style={{ width: '100%', maxWidth: '100%' }}>
                    <section className="section animate-in">
                        <label className="form-label">Leave Type</label>
                        <div className="stats-grid">
                            <button
                                type="button"
                                className={`stat-card ${leaveType === 'annual' ? '' : ''}`}
                                onClick={() => setLeaveType('annual')}
                                style={{
                                    cursor: 'pointer',
                                    border: leaveType === 'annual' ? 'var(--border-width) solid var(--color-primary)' : '2px solid transparent',
                                    textAlign: 'center'
                                }}
                            >
                                <div className="stat-label">Annual Leave</div>
                                <div className="text-muted mt-sm" style={{ fontSize: '0.75rem' }}>
                                    {figures ? `${bookable(figures.annual)} days left` : '…'}
                                </div>
                                {figures && figures.annual.carried > 0 && (
                                    <div className="text-muted" style={{ fontSize: '0.7rem' }}>
                                        incl. {carriedText(figures.annual.carried, figures.annual.carriedExpiresOn)} carried
                                    </div>
                                )}
                            </button>
                            <button
                                type="button"
                                className="stat-card"
                                onClick={() => setLeaveType('medical')}
                                style={{
                                    cursor: 'pointer',
                                    border: leaveType === 'medical' ? 'var(--border-width) solid var(--color-primary)' : '2px solid transparent',
                                    textAlign: 'center'
                                }}
                            >
                                <div className="stat-label">Medical Leave</div>
                                <div className="text-muted mt-sm" style={{ fontSize: '0.75rem' }}>
                                    {figures ? `${bookable(figures.medical)} days left` : '…'}
                                </div>
                            </button>
                            <button
                                type="button"
                                className="stat-card"
                                onClick={() => setLeaveType('special')}
                                style={{
                                    cursor: 'pointer',
                                    border: leaveType === 'special' ? 'var(--border-width) solid var(--color-primary)' : '2px solid transparent',
                                    textAlign: 'center'
                                }}
                            >
                                <div className="stat-label">Special Leave</div>
                                <div className="text-muted mt-sm" style={{ fontSize: '0.75rem' }}>
                                    No balance
                                </div>
                            </button>
                        </div>
                    </section>

                    <section className="section animate-in">
                        <div className="form-group">
                            <label htmlFor="startDate" className="form-label">
                                Start Date
                            </label>
                            <input
                                id="startDate"
                                type="date"
                                className="form-input"
                                value={startDate}
                                onChange={(e) => {
                                    setStartDate(e.target.value);
                                    setFiguresDate(e.target.value && inRange(e.target.value) ? e.target.value : '');
                                    if (e.target.value && endDateRef.current) {
                                        setTimeout(() => {
                                            endDateRef.current?.focus();
                                        }, 150);
                                    }
                                }}
                                min={yearStart}
                                max={yearEnd}
                                style={{ width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}
                                required
                            />
                            {notOpenYet && (
                                <p role="alert" className="form-hint mt-xs" style={{ fontSize: '0.8rem', color: 'var(--color-warning, #B45309)', fontWeight: 600 }}>
                                    {notOpenYet} Choose a date in {today.slice(0, 4)}, or apply on or after 1 January.
                                </p>
                            )}
                            {carriedOnly && kindFigures && (
                                <p className="form-hint mt-xs text-muted" style={{ fontSize: '0.75rem' }}>
                                    You can book your {carriedText(kindFigures.carried, kindFigures.carriedExpiresOn)}, carried from {kindFigures.year - 1}. {closedYear}
                                </p>
                            )}
                            {kindFigures && hasBalance && startDate && !closedYear && (
                                <p className="form-hint mt-xs text-muted" style={{ fontSize: '0.75rem' }}>
                                    {kindFigures.remaining} day{kindFigures.remaining === 1 ? '' : 's'} left in {kindFigures.year}
                                    {kindFigures.carried > 0 ? `, plus ${carriedText(kindFigures.carried, kindFigures.carriedExpiresOn)} carried` : ''}
                                </p>
                            )}
                        </div>

                        <div className="form-group">
                            <label htmlFor="endDate" className="form-label">
                                End Date
                            </label>
                            <input
                                ref={endDateRef}
                                id="endDate"
                                type="date"
                                className="form-input"
                                value={endDate}
                                onChange={(e) => {
                                    setEndDate(e.target.value);
                                    if (e.target.value && leaveType === 'medical' && reasonRef.current) {
                                        setTimeout(() => {
                                            reasonRef.current?.focus();
                                            reasonRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                                        }, 200);
                                    }
                                }}
                                min={startDate || yearStart}
                                max={yearEnd}
                                style={{ width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}
                                required
                            />
                        </div>
                    </section>

                    {isRetrospective && (
                        <section className="section animate-in">
                            <div className="card" style={{ border: '2px solid var(--color-warning, #f59e0b)', background: 'var(--color-warning-light, var(--color-status-warning-bg))' }}>
                                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem' }}>
                                    <div>
                                        <div style={{ fontWeight: 'var(--font-weight-heading)', marginBottom: '0.25rem' }}>Retrospective Request</div>
                                        <div className="text-muted" style={{ fontSize: '0.875rem' }}>
                                            These dates are in the past. Your request will go through the standard approval process.
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </section>
                    )}

                    {leaveType === 'special' && (
                        <section className="section animate-in">
                            <div className="form-group">
                                <label htmlFor="specialType" className="form-label">
                                    Type of Special Leave <span className="text-danger">*</span>
                                </label>
                                {specialTypes !== null && specialTypes.length === 0 ? (
                                    <p className="text-muted" style={{ fontSize: '0.875rem' }}>
                                        Your café has no special leave types yet. Ask the owner to add one.
                                    </p>
                                ) : (
                                    <select
                                        id="specialType"
                                        className="form-input form-select"
                                        value={specialTypeId}
                                        onChange={(e) => setSpecialTypeId(e.target.value)}
                                        disabled={specialTypes === null}
                                        style={{ width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}
                                        required
                                    >
                                        <option value="">{specialTypes === null ? 'Loading…' : 'Choose a type'}</option>
                                        {(specialTypes ?? []).map((t) => (
                                            <option key={t.id} value={t.id}>{t.name}</option>
                                        ))}
                                    </select>
                                )}
                            </div>
                        </section>
                    )}

                    {(leaveType === 'medical' || leaveType === 'special') && (
                        <section className="section animate-in">
                            {leaveType === 'medical' && (
                            <div className="form-group">
                                <label className="form-label">
                                    Reason for Leave <span className="text-danger">*</span>
                                </label>
                                <textarea
                                    ref={reasonRef}
                                    className="form-input"
                                    rows={3}
                                    placeholder="e.g. Fever, Flu, Dental"
                                    value={reason}
                                    onChange={(e) => setReason(e.target.value)}
                                    required
                                    style={{ resize: 'none', width: '100%', maxWidth: '100%', boxSizing: 'border-box' }}
                                />
                            </div>
                            )}

                            <div className="form-group">
                                <label className="form-label">
                                    {leaveType === 'special' ? 'Supporting Document' : 'Medical Certificate (MC)'} <span className="text-danger">*</span>
                                </label>
                                <div className="file-upload-wrapper" style={{ position: 'relative' }}>
                                    <input
                                        type="file"
                                        id="mc-upload"
                                        accept=".jpg,.png,.pdf"
                                        onChange={(e) => setFile(e.target.files?.[0] || null)}
                                        className="hidden-file-input"
                                        style={{
                                            opacity: 0,
                                            position: 'absolute',
                                            top: 0,
                                            left: 0,
                                            width: '100%',
                                            height: '100%',
                                            cursor: 'pointer',
                                            zIndex: 2
                                        }}
                                        required
                                    />
                                    <div
                                        className="btn btn-outline btn-block"
                                        style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            gap: '0.5rem',
                                            padding: '1rem',
                                            border: 'var(--border-width) dashed var(--color-black)',
                                            background: file ? 'var(--color-concrete)' : 'transparent'
                                        }}
                                    >
                                        {file ? (
                                            <>
                                                <FileText size={20} />
                                                <span className="truncate">{file.name}</span>
                                            </>
                                        ) : (
                                            <>
                                                <Upload size={20} />
                                                <span>{leaveType === 'special' ? 'Upload document (PDF/Image)' : 'Upload MC (PDF/Image)'}</span>
                                            </>
                                        )}
                                    </div>
                                </div>
                                <p className="form-hint mt-xs text-muted" style={{ fontSize: '0.75rem' }}>
                                    Supported: .jpg, .png, .pdf (Max 5MB)
                                </p>
                            </div>
                        </section>
                    )}

                    {daysRequested > 0 && (
                        <section className="section animate-in">
                            <div className="card">
                                <div className="card-header">
                                    <div>
                                        <div className="card-title">Request Summary</div>
                                        <div className="card-subtitle">
                                            {leaveType === 'annual' ? 'Annual' : leaveType === 'medical' ? 'Medical' : 'Special'} Leave
                                        </div>
                                    </div>
                                </div>
                                <div className="leave-days">
                                    {daysRequested} <span>day{daysRequested !== 1 ? 's' : ''}</span>
                                </div>
                                {overBalance && (
                                    <div className="form-error mt-md">
                                        You only have {availableBalance} day{availableBalance !== 1 ? 's' : ''} left but requested {daysRequested}. Please shorten your dates.
                                    </div>
                                )}
                            </div>
                        </section>
                    )}

                    {(error || figuresError) && (
                        <div className="form-error mb-md">
                            {error || figuresError}
                        </div>
                    )}

                    <section className="section animate-in">
                        <button
                            type="submit"
                            className="btn btn-primary btn-block btn-lg"
                            disabled={submitting || daysRequested === 0 || overBalance || checkingBalance || !!notOpenYet}
                            title={overBalance ? `Insufficient balance (${availableBalance} days available)` : undefined}
                        >
                            {submitting ? (uploading ? 'Uploading Proof...' : 'Submitting...') : 'Submit Request'}
                        </button>

                        <button
                            type="button"
                            className="btn btn-ghost btn-block mt-md"
                            onClick={() => router.back()}
                        >
                            Cancel
                        </button>
                    </section>
                </form>
            </div>
        </main>
    );
}
