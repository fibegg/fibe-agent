import {
  ACTIVITY_TYPE_FILTERS,
} from './activity-review-utils';
import { useT, type TranslationKey } from './i18n';

const FILTER_LABEL_KEYS: Record<(typeof ACTIVITY_TYPE_FILTERS)[number], TranslationKey> = {
  reasoning: 'activity.reasoning',
  stream_start: 'activity.started',
  step: 'activity.step',
  tool_call: 'activity.command',
  file_created: 'activity.file',
  task_complete: 'activity.complete',
};

export interface ActivityTypeFiltersProps {
  typeFilter: string[];
  onTypeFilterChange: (filter: string[]) => void;
}

export function ActivityTypeFilters({ typeFilter, onTypeFilterChange }: ActivityTypeFiltersProps) {
  const t = useT();
  const isAllActive = typeFilter.length === 0;
  const filters = [
    { key: '__all', label: t('activity.all'), active: isAllActive },
    ...ACTIVITY_TYPE_FILTERS.map((key) => ({
      key,
      label: t(FILTER_LABEL_KEYS[key]),
      active: typeFilter.includes(key),
    })),
  ];
  const toggleFilter = (key: string) => {
    if (typeFilter.includes(key)) {
      onTypeFilterChange(typeFilter.filter((f) => f !== key));
    } else {
      onTypeFilterChange([...typeFilter, key]);
    }
  };

  const buttonClass = (active: boolean) =>
    `h-8 shrink-0 rounded-md px-3 text-[11px] font-medium transition-colors ${
      active
        ? 'bg-primary text-primary-foreground shadow-none'
        : 'text-muted-foreground hover:bg-background hover:text-foreground'
    }`;

  return (
    <div
      className="flex w-full min-w-0 flex-wrap gap-1 rounded-lg border border-border/50 bg-muted/20 p-1"
      role="group"
      aria-label={t('activity.filter')}
    >
      <button
        type="button"
        onClick={() => onTypeFilterChange([])}
        aria-pressed={isAllActive}
        className={buttonClass(isAllActive)}
      >
        {t('activity.all')}
      </button>
      {filters.slice(1).map((filter) => (
        <button
          key={filter.key}
          type="button"
          onClick={() => toggleFilter(filter.key)}
          aria-pressed={filter.active}
          className={buttonClass(filter.active)}
        >
          {filter.label}
        </button>
      ))}
    </div>
  );
}
