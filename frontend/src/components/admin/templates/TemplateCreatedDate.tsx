const dateFormat = new Intl.DateTimeFormat('en-AU', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

export function TemplateCreatedDate({ createdAt }: { createdAt?: string | null }) {
  const date = createdAt ? new Date(createdAt) : null;
  if (!date || !Number.isFinite(date.getTime())) return null;

  return (
    <time dateTime={date.toISOString()} className="mt-1 block text-[11px] font-medium text-slate-600">
      Created {dateFormat.format(date)}
    </time>
  );
}
