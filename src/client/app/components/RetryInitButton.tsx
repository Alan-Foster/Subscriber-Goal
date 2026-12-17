import { translate } from "../../../shared/i18n/catalog";

export function RetryInitButton({
  onRetry,
}: {
  onRetry: (() => void) | undefined;
}) {
  if (!onRetry) return null;
  return (
    <button
      type="button"
      className="mx-auto mt-1 block cursor-pointer rounded-full bg-[color:var(--sg-accent)] px-4 py-2 text-sm font-semibold text-[color:var(--sg-button-text)]"
      onClick={onRetry}
    >
      {translate(undefined, "post.retryInit")}
    </button>
  );
}
