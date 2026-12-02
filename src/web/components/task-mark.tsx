export function TaskMark({
  status,
  size = 19,
}: {
  status: 'working' | 'needs_you' | 'done';
  size?: number;
}) {
  return (
    <svg
      className="task-mark"
      data-status={status}
      viewBox="0 0 32 32"
      width={size}
      height={size}
      role="img"
      aria-label={status === 'needs_you' ? 'Needs you' : status === 'done' ? 'Done' : 'Working'}
    >
      {status === 'needs_you' ? (
        <>
          <rect className="task-mark-fill" x="2" y="2" width="28" height="28" rx="9" />
          <text
            className="task-mark-ask"
            x="16"
            y="16"
            textAnchor="middle"
            dominantBaseline="central"
          >
            ?
          </text>
        </>
      ) : status === 'done' ? (
        <>
          <rect className="task-mark-frame" x="3.5" y="3.5" width="25" height="25" rx="8" />
          <path className="task-mark-check" d="M11 16.5l3.5 3.5 6.5-7.5" />
        </>
      ) : (
        <circle className="task-mark-arc" cx="16" cy="16" r="10" strokeDasharray="40 22.85" />
      )}
    </svg>
  );
}
