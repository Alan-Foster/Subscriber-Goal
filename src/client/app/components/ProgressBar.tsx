import { useEffect, useRef, useState, type CSSProperties } from "react";
import { formatSubscriberCount } from "../../../shared/numberFormat";
import { usePrefersReducedMotion } from "../../hooks/usePrefersReducedMotion";

type ProgressBarProps = {
  label: string;
  start?: number;
  end?: number;
  current?: number;
  showText?: boolean;
  width?: CSSProperties["width"];
};

export const ProgressBar = ({
  label,
  start,
  end,
  current,
  showText = false,
  width = "70%",
}: ProgressBarProps) => {
  const [animatedProgress, setAnimatedProgress] = useState(0);
  const fillRef = useRef<HTMLDivElement>(null);
  const prefersReducedMotion = usePrefersReducedMotion();
  const isInvalid =
    start === undefined ||
    end === undefined ||
    current === undefined ||
    end <= start;
  const progress = isInvalid
    ? 0
    : Math.min(((current - start) / (end - start)) * 100, 100);

  useEffect(() => {
    if (isInvalid) {
      setAnimatedProgress(0);
      return;
    }
    const frame = requestAnimationFrame(() => {
      setAnimatedProgress(progress);
    });
    return () => cancelAnimationFrame(frame);
  }, [isInvalid, progress]);

  // Matches the entrance transition below: same duration and ease-out curve.
  const replayFill = () => {
    if (prefersReducedMotion) return;
    fillRef.current?.animate?.([{ width: "0%", offset: 0 }], {
      duration: 700,
      easing: "cubic-bezier(0, 0, 0.2, 1)",
    });
  };

  // Clicking only replays the fill. Reddit allows subscribing from the Join
  // button alone, so this is deliberately not a button.
  return (
    <div
      className="sg-hover-grow relative"
      style={{ width }}
      data-celebration-interactive="true"
      data-replay-only="true"
      onClick={replayFill}
    >
      <div
        className="h-6 w-full rounded-md border border-[color:var(--sg-border-strong)] bg-[color:var(--sg-progress-track-bg)]"
        {...(!isInvalid
          ? {
              role: "progressbar",
              "aria-label": label,
              "aria-valuemin": start,
              "aria-valuemax": end,
              "aria-valuenow": current,
            }
          : {})}
      >
        {!isInvalid ? (
          <div
            ref={fillRef}
            className="h-full rounded-md bg-[color:var(--sg-accent)] transition-[width] duration-700 ease-out"
            style={{ width: `${animatedProgress}%` }}
          />
        ) : null}
      </div>
      {showText && !isInvalid ? (
        <div className="absolute inset-0 flex items-center justify-center text-sm leading-5 font-bold text-[color:var(--sg-progress-text)]">
          {formatSubscriberCount(current)} / {formatSubscriberCount(end)}
        </div>
      ) : null}
    </div>
  );
};
