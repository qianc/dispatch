import { cx } from './ui.tsx';

/** The lines of a change, as git writes it. */
export function Patch({ patch }: { patch: string }) {
  return (
    <pre className="text-[11.5px] leading-[1.45] font-mono overflow-x-auto bg-bg">
      {patch.split('\n').map((line, i) => (
        <div
          key={i}
          className={cx(
            'px-2 whitespace-pre',
            line.startsWith('+') && 'bg-ok/10 text-ok',
            line.startsWith('-') && 'bg-bad/10 text-bad',
            line.startsWith('@@') && 'text-accent bg-accent/5',
          )}
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  );
}
