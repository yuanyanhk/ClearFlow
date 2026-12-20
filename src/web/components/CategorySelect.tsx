import type { Category, CategoryType } from '../../core/types.ts';

interface CategorySelectProps {
  id?: string;
  value: string;
  onChange: (categoryId: string) => void;
  categories: readonly Category[];
  txType?: CategoryType;
  includeEmptyOption?: boolean;
  emptyLabel?: string;
  includeParentsInFilterMode?: boolean;
  disabled?: boolean;
  testId?: string;
  className?: string;
}

export function CategorySelect({
  id,
  value,
  onChange,
  categories,
  txType,
  includeEmptyOption = true,
  emptyLabel = '请选择分类',
  includeParentsInFilterMode = false,
  disabled = false,
  testId,
  className,
}: CategorySelectProps) {
  const active = categories.filter((c) => !c.archived && (!txType || c.type === txType));

  if (includeParentsInFilterMode) {
    const types: CategoryType[] = txType ? [txType] : ['expense', 'income'];
    return (
      <select
        id={id}
        data-testid={testId}
        className={className}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
      >
        {includeEmptyOption && <option value="">{emptyLabel}</option>}
        {types.map((t) => {
          const parents = active.filter((c) => c.type === t && c.parentId === null);
          return parents.map((parent) => {
            const children = active.filter((c) => c.parentId === parent.id);
            const prefix = txType ? '' : t === 'expense' ? '[支出] ' : '[收入] ';
            return (
              <optgroup key={parent.id} label={`${prefix}${parent.name}`}>
                <option value={parent.id}>
                  {prefix}
                  {parent.name}（全部一级）
                </option>
                {children.map((child) => (
                  <option key={child.id} value={child.id}>
                    {parent.name} / {child.name}
                  </option>
                ))}
              </optgroup>
            );
          });
        })}
      </select>
    );
  }

  const parents = active.filter((c) => c.parentId === null);
  const orphans = active.filter(
    (c) => c.parentId !== null && !parents.some((p) => p.id === c.parentId),
  );

  return (
    <select
      id={id}
      data-testid={testId}
      className={className}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
    >
      {includeEmptyOption && <option value="">{emptyLabel}</option>}
      {parents.map((parent) => {
        const children = active.filter((c) => c.parentId === parent.id);
        if (children.length === 0) {
          return (
            <option key={parent.id} value={parent.id}>
              {parent.name}
            </option>
          );
        }
        return (
          <optgroup key={parent.id} label={parent.name}>
            {children.map((child) => (
              <option key={child.id} value={child.id}>
                {parent.name} / {child.name}
              </option>
            ))}
          </optgroup>
        );
      })}
      {orphans.length > 0 && (
        <optgroup label="其他">
          {orphans.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}
