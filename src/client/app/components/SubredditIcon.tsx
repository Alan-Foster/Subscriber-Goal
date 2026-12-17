import { LoadingElement } from "./LoadingElement";

type SubredditIconProps = {
  iconUrl?: string;
  size?: number;
  interactive?: boolean;
  hoverable?: boolean;
};

export const SubredditIcon = ({
  iconUrl,
  size = 80,
  interactive = false,
  hoverable = true,
}: SubredditIconProps) => {
  const dimensionStyle = { width: size, height: size };
  return (
    <div
      className={`${hoverable ? "sg-hover-grow" : ""} flex items-center justify-center rounded-full bg-[color:var(--sg-surface)]`}
      style={dimensionStyle}
    >
      <LoadingElement isLoading={!iconUrl} className="h-full w-full">
        {iconUrl ? (
          <img
            src={iconUrl}
            alt="Subreddit icon"
            data-celebration-interactive={interactive ? "true" : undefined}
            width={size}
            height={size}
            className={`h-full w-full rounded-full object-cover ${
              interactive ? "cursor-pointer" : ""
            }`}
          />
        ) : null}
      </LoadingElement>
    </div>
  );
};
