import {
  getSecondaryActions,
  getSubscriptionAction,
} from "./subGoalPageActions";
import type {
  CtaOnlyState,
  SubscriberGoalState,
  SubGoalState,
} from "../../../shared/types/api";
import { getSubGoalPostMessages } from "../../../shared/subGoalPostI18n";
import { ProgressBar } from "../components/ProgressBar";
import { SubscriptionButton } from "../components/SubscriptionButton";
import { SubredditIcon } from "../components/SubredditIcon";
import { TopButtons } from "../components/TopButtons";
import {
  AfterSubscribeButton,
  usePendingClick,
} from "../components/AfterSubscribeButton";
import type { NavigationTarget } from "../../../shared/types/api";
import { TinyActionLayout } from "../components/TinyActionLayout";
import { getGoalJourneyContext } from "../../analytics/goalJourneyAnalytics";
import { getNotificationMessages } from "../../../shared/notificationI18n";
import { LoggedOutAuthButtons } from "../components/LoggedOutAuthButtons";
import { ResponsiveHeaderText } from "../components/ResponsiveHeaderText";

type SubGoalPageProps = {
  state: Exclude<SubGoalState, CtaOnlyState>;
  onSubscribe: () => void;
  onVisitPromoSub: () => void;
  isSubmitting: boolean;
  shareUsername: boolean;
  onShareUsernameChange: (value: boolean) => void;
  notice: string | null;
  onAfterSubscribeNavigate: (target: string | NavigationTarget) => void;
  onNotifications?: () => void;
  onStatistics?: () => void;
};

type GoalActionProps = Pick<
  SubGoalPageProps,
  "onSubscribe" | "onAfterSubscribeNavigate"
> & {
  subscription: ReturnType<typeof getSubscriptionAction>;
};

const TinyGoalLayout = ({
  state,
  onSubscribe,
  onAfterSubscribeNavigate,
  subscription,
}: GoalActionProps & {
  state: Extract<SubGoalPageProps["state"], { postHeight: "tiny" }>;
}) => {
  const messages = getSubGoalPostMessages(state.language);
  const {
    afterSubscribeAction,
    buttonMode,
    buttonLabel,
    showAuthenticationButtons,
  } = subscription;
  const actionButton = showAuthenticationButtons ? (
    <LoggedOutAuthButtons
      signUpLabel={messages.signUpButton}
      logInLabel={messages.logInButton}
      onAuthenticate={onSubscribe}
    />
  ) : afterSubscribeAction ? (
    <AfterSubscribeButton
      action={afterSubscribeAction}
      analyticsContext={getGoalJourneyContext(state)}
      language={state.language}
      onNavigate={onAfterSubscribeNavigate}
      trackClicks={state.trackCtaClicks === true}
    />
  ) : (
    <SubscriptionButton
      label={buttonLabel}
      mode={buttonMode}
      onClick={onSubscribe}
    />
  );

  return (
    <div
      className="relative flex h-full w-full items-center justify-center px-4 py-3 text-center text-[color:var(--sg-text-primary)]"
      data-sg-theme={state.colorTheme}
    >
      <TinyActionLayout
        state={state}
        showCtaActivity={Boolean(afterSubscribeAction)}
      >
        {actionButton}
      </TinyActionLayout>
    </div>
  );
};

const GoalActionArea = ({
  state,
  onSubscribe,
  onAfterSubscribeNavigate,
  subscription,
  isSubmitting,
}: GoalActionProps & {
  state: Exclude<SubGoalPageProps["state"], { postHeight: "tiny" }>;
  isSubmitting: boolean;
}) => {
  const pendingClick = usePendingClick();
  const {
    afterSubscribeAction,
    buttonMode,
    buttonLabel,
    showAuthenticationButtons,
    authenticated,
  } = subscription;
  const messages = getSubGoalPostMessages(state.language);
  const { automaticAction, secondaryAction } = getSecondaryActions(
    state,
    authenticated,
    isSubmitting,
  );
  const joinButton = (
    <SubscriptionButton
      label={buttonLabel}
      mode={buttonMode}
      onClick={onSubscribe}
    />
  );
  const configuredActionButton = afterSubscribeAction ? (
    <AfterSubscribeButton
      action={afterSubscribeAction}
      pendingClick={pendingClick}
      analyticsContext={getGoalJourneyContext(state)}
      language={state.language}
      onNavigate={onAfterSubscribeNavigate}
      trackClicks={state.trackCtaClicks === true}
    />
  ) : null;
  const singleAction = configuredActionButton ?? joinButton;
  const twoActionArea = secondaryAction ? (
    <div
      className="flex w-full max-w-[640px] flex-col items-center justify-center gap-5 sm:flex-row sm:gap-6 [&>.sg-attention-host]:max-w-full [&>.sg-attention-host]:min-w-0 [&>.sg-attention-host]:flex-[0_1_auto] [&>.sg-attention-host>button]:w-full [&>.sg-attention-host>button]:min-w-0"
      data-subgoal-action-area="two-actions"
    >
      <AfterSubscribeButton
        action={secondaryAction}
        pendingClick={pendingClick}
        analyticsContext={getGoalJourneyContext(state)}
        language={state.language}
        onNavigate={onAfterSubscribeNavigate}
        trackClicks={state.trackCtaClicks === true}
      />
      {automaticAction && automaticAction.type !== "disabled" ? (
        <AfterSubscribeButton
          action={automaticAction}
          pendingClick={pendingClick}
          analyticsContext={getGoalJourneyContext(state)}
          automaticAction={automaticAction.type}
          language={state.language}
          onNavigate={onAfterSubscribeNavigate}
        />
      ) : (
        joinButton
      )}
    </div>
  ) : null;
  const responsiveActionArea = secondaryAction ? (
    state.postHeight === "short" ? (
      <>
        <div className="sm:hidden">{singleAction}</div>
        <div className="hidden sm:flex">{twoActionArea}</div>
      </>
    ) : (
      twoActionArea
    )
  ) : (
    singleAction
  );

  return (
    <>
      {showAuthenticationButtons ? (
        <LoggedOutAuthButtons
          signUpLabel={messages.signUpButton}
          logInLabel={messages.logInButton}
          onAuthenticate={onSubscribe}
        />
      ) : (
        responsiveActionArea
      )}
    </>
  );
};

const GoalHeader = ({
  state,
  onVisitSubreddit,
  notice,
  isSubmitting,
  balanceShareUsernameControlOnDesktop,
}: Pick<SubGoalPageProps, "notice" | "isSubmitting"> & {
  state: SubscriberGoalState;
  onVisitSubreddit: () => void;
  balanceShareUsernameControlOnDesktop: boolean;
}) => {
  const showNotice = Boolean(notice);
  const headerText = state.headerText ?? `r/${state.subreddit.name}`;
  return (
    <div
      className={`w-full pt-12 ${
        balanceShareUsernameControlOnDesktop ? "sm:pt-4" : ""
      }`}
    >
      <div className="relative h-10 w-full" data-subgoal-header="true">
        <div
          className={`absolute inset-0 flex items-center justify-center text-xl font-bold leading-7 text-[color:var(--sg-text-primary)] transition-opacity duration-500 whitespace-nowrap motion-reduce:transition-none ${
            showNotice ? "pointer-events-none opacity-0" : "opacity-100"
          }`}
        >
          <button
            type="button"
            aria-hidden={showNotice}
            disabled={showNotice || isSubmitting}
            onClick={onVisitSubreddit}
            className="max-w-full cursor-pointer border-0 bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--sg-border-strong)] disabled:cursor-default"
            data-subgoal-subreddit-link="true"
          >
            <span
              className="sg-header-group flex max-w-full items-center justify-center gap-2.5"
              data-subgoal-header-group="true"
            >
              <SubredditIcon
                iconUrl={state.subreddit.icon}
                size={40}
                hoverable={false}
                interactive
              />
              <ResponsiveHeaderText text={headerText} />
            </span>
          </button>
        </div>
        <div
          aria-live="polite"
          className={`absolute inset-0 flex items-center justify-center gap-1 text-xl font-bold leading-7 text-[color:var(--sg-text-primary)] transition-opacity duration-500 whitespace-nowrap motion-reduce:transition-none ${
            showNotice ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
        >
          <span className="w-full truncate text-center">{notice ?? ""}</span>
        </div>
      </div>
    </div>
  );
};

export const SubGoalPage = ({
  state,
  onSubscribe,
  onVisitPromoSub,
  isSubmitting,
  shareUsername,
  onShareUsernameChange,
  notice,
  onAfterSubscribeNavigate,
  onNotifications,
  onStatistics,
}: SubGoalPageProps) => {
  const messages = getSubGoalPostMessages(state.language);
  const notificationMessages = getNotificationMessages(state.language);
  const subscription = getSubscriptionAction(state, isSubmitting);
  if (state.postHeight === "tiny") {
    return (
      <TinyGoalLayout
        state={state}
        subscription={subscription}
        onSubscribe={onSubscribe}
        onAfterSubscribeNavigate={onAfterSubscribeNavigate}
      />
    );
  }
  const isDisabled =
    subscription.buttonMode === "submitting" ||
    subscription.buttonMode === "subscribed";
  const showShareUsernameControl = !state.subscribed && !state.subreddit.isNsfw;
  const balanceShareUsernameControlOnDesktop =
    state.postHeight === "regular" && showShareUsernameControl;

  return (
    <div
      className="relative flex h-full w-full flex-col items-center justify-center gap-6 px-4 py-6 text-center text-[color:var(--sg-text-primary)]"
      data-sg-theme={state.colorTheme}
    >
      <TopButtons
        onStatisticsPressed={onStatistics}
        onNotificationsPressed={onNotifications}
        notificationLabel={notificationMessages.label}
        onVisitPromoSubPressed={onVisitPromoSub}
        promoSubreddit={state.appSettings.promoSubreddit}
        language={state.language}
      />
      <GoalHeader
        state={state}
        onVisitSubreddit={() =>
          onAfterSubscribeNavigate(
            `https://www.reddit.com/r/${state.subreddit.name}/`,
          )
        }
        notice={notice}
        isSubmitting={isSubmitting}
        balanceShareUsernameControlOnDesktop={
          balanceShareUsernameControlOnDesktop
        }
      />
      <ProgressBar
        label={messages.progressAriaLabel}
        {...(state.subreddit.subscribers
          ? { current: state.subreddit.subscribers }
          : {})}
        {...(state.goal === null ? {} : { end: state.goal })}
        start={0}
        showText
        width="70%"
      />
      <GoalActionArea
        state={state}
        subscription={subscription}
        onSubscribe={onSubscribe}
        onAfterSubscribeNavigate={onAfterSubscribeNavigate}
        isSubmitting={isSubmitting}
      />
      {!showShareUsernameControl ? (
        <div className="h-5" />
      ) : (
        <label
          className={`flex items-center gap-2 text-xs text-[color:var(--sg-text-muted)] ${
            isDisabled ? "cursor-not-allowed" : "cursor-pointer"
          }`}
        >
          <input
            type="checkbox"
            className="sg-hover-grow h-3 w-3 cursor-pointer accent-[color:var(--sg-accent)] disabled:cursor-not-allowed"
            checked={shareUsername}
            disabled={isDisabled}
            onChange={(event) => onShareUsernameChange(event.target.checked)}
          />
          <span className="sg-hover-grow">{messages.shareUsernameLabel}</span>
        </label>
      )}
      <div className="h-5" />
    </div>
  );
};
