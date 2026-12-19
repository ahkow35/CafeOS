'use client';

import { Palmtree, Stethoscope, FileText, Check, X, Trash2 } from 'lucide-react';
import { LeaveRequest } from '@/lib/database.types';
import { openMedicalCert } from '@/lib/storageUtils';
import StatusBadge from '@/components/StatusBadge';
import { leaveTypeLabel } from '@/lib/workflows/labels';

interface LeaveRequestCardProps {
    request: LeaveRequest;
    userName?: string;
    showActions?: boolean;
    onApprove?: () => void;
    onReject?: () => void;
    onCancel?: () => void;
}

export default function LeaveRequestCard({
    request,
    userName,
    showActions = false,
    onApprove,
    onReject,
    onCancel,
}: LeaveRequestCardProps) {
    const formatDate = (dateStr: string) => {
        return new Date(dateStr).toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
        });
    };

    return (
        <div className="card leave-request-card" style={{ position: 'relative' }}>
            {/* Cancel Button for Pending Requests */}
            {onCancel && (request.status === 'pending_manager' || request.status === 'pending_owner') && (
                <button
                    onClick={(e) => {
                        e.stopPropagation();
                        onCancel();
                    }}
                    className="btn btn-ghost btn-sm"
                    style={{
                        position: 'absolute',
                        top: '12px',
                        right: '12px',
                        color: 'var(--color-danger)',
                        padding: '4px 8px'
                    }}
                    title="Recall Request"
                >
                    <Trash2 size={18} />
                </button>
            )}

            <div className="leave-request-header" style={{ paddingRight: onCancel ? '40px' : '0' }}>
                <div className="leave-request-type">
                    {request.leave_type === 'annual' ? (
                        <Palmtree size={20} className="leave-type-icon" />
                    ) : request.leave_type === 'special' ? (
                        <FileText size={20} className="leave-type-icon" />
                    ) : (
                        <Stethoscope size={20} className="leave-type-icon" />
                    )}
                    <span>{leaveTypeLabel(request)}</span>
                    {request.is_retrospective && (
                        <span className="badge badge-neutral" style={{ fontSize: '0.65rem', marginLeft: '0.25rem' }}>
                            Retrospective
                        </span>
                    )}
                </div>
                <StatusBadge workflow="leave" status={request.status} />
            </div>

            {userName && (
                <div className="leave-request-user">
                    <strong>{userName}</strong>
                </div>
            )}

            <div className="leave-request-dates">
                <span className="leave-date-range">
                    {formatDate(request.start_date)} → {formatDate(request.end_date)}
                </span>
                <span className="leave-days">
                    {request.days_requested} day{request.days_requested !== 1 ? 's' : ''}
                </span>
            </div>

            {/* Medical Leave Details */}
            {(request.reason || request.attachment_url) && (
                <div className="leave-request-details" style={{ marginTop: '1rem', padding: '1rem', border: 'var(--border-strong)' }}>
                    {request.reason && (
                        <div className="mb-sm">
                            <div className="text-muted" style={{ fontSize: '0.75rem', textTransform: 'var(--text-transform-heading)', fontWeight: 'var(--font-weight-bold)' }}>Reason</div>
                            <div>{request.reason}</div>
                        </div>
                    )}
                    {request.attachment_url && (
                        <button
                            onClick={() => openMedicalCert(request.attachment_url!)}
                            className="btn btn-outline btn-sm btn-block"
                            style={{ marginTop: '0.5rem' }}
                        >
                            <Stethoscope size={16} />
                            <span>View Proof</span>
                        </button>
                    )}
                </div>
            )}

            {showActions && (request.status === 'pending_manager' || request.status === 'pending_owner') && (
                <div className="leave-request-actions">
                    <button
                        className="btn btn-success btn-sm"
                        onClick={onApprove}
                    >
                        <Check size={16} />
                        <span>Approve</span>
                    </button>
                    <button
                        className="btn btn-danger btn-sm"
                        onClick={onReject}
                    >
                        <X size={16} />
                        <span>Decline</span>
                    </button>
                </div>
            )}
        </div>
    );
}
