'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';

interface LeaveBalanceCardProps {
    annualBalance: number | string;
    medicalBalance: number | string;
    /** Carried days still usable today and the last day to use them (carry-forward on and before the cutoff). */
    carriedNote?: string | null;
}

export default function LeaveBalanceCard({ annualBalance, medicalBalance, carriedNote }: LeaveBalanceCardProps) {
    const { slug } = useParams<{ slug: string }>();
    const base = `/c/${slug}`;

    return (
        <div className="stats-grid">
            <Link href={`${base}/leave/apply?type=annual`} style={{ textDecoration: 'none' }}>
                <div className="stat-card" style={{ cursor: 'pointer' }}>
                    <div className="stat-label" style={{ textTransform: 'var(--text-transform-heading)', fontWeight: 'var(--font-weight-bold)', marginBottom: '0.5rem', whiteSpace: 'nowrap' }}>
                        Annual Leave
                    </div>
                    <div className="stat-value" style={{
                        background: 'var(--color-black)',
                        color: 'var(--color-neon)',
                        fontSize: '3rem',
                        padding: '1rem',
                        display: 'inline-block',
                        width: '100%',
                        fontFamily: 'var(--font-heading)'
                    }}>
                        {annualBalance}
                    </div>
                    {carriedNote && (
                        <div className="text-muted" style={{ fontSize: '0.75rem', marginTop: '0.5rem' }}>{carriedNote}</div>
                    )}
                </div>
            </Link>
            <Link href={`${base}/leave/apply?type=medical`} style={{ textDecoration: 'none' }}>
                <div className="stat-card" style={{ cursor: 'pointer' }}>
                    <div className="stat-label" style={{ textTransform: 'var(--text-transform-heading)', fontWeight: 'var(--font-weight-bold)', marginBottom: '0.5rem', whiteSpace: 'nowrap' }}>
                        Medical Leave
                    </div>
                    <div className="stat-value" style={{
                        background: 'var(--color-black)',
                        color: 'var(--color-white)',
                        fontSize: '3rem',
                        padding: '1rem',
                        display: 'inline-block',
                        width: '100%',
                        fontFamily: 'var(--font-heading)'
                    }}>
                        {medicalBalance}
                    </div>
                </div>
            </Link>
        </div>
    );
}
