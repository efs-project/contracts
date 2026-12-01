import type { CheckOutcome } from "~~/utils/efs/swarmDownload";

/** How previewed external bytes fared against the fingerprint (`contentHash`) their publisher recorded. */
export type Verification = Exclude<CheckOutcome, "mismatch">;

const COPY: Record<Verification, { label: string; className: string; text: string }> = {
  verified: {
    label: "Fingerprint matches",
    className: "badge-success",
    text: "This copy matches the fingerprint its publisher recorded, so it's the file they published. That doesn't mean it's safe to open.",
  },
  "no-claim": {
    label: "Not checked",
    className: "badge-ghost",
    text: "The publisher didn't record a fingerprint, so nothing confirms this is their file.",
  },
  "unreadable-claim": {
    label: "Not checked",
    className: "badge-ghost",
    text: "The publisher's fingerprint is in a form this Explorer can't read, so this copy wasn't checked.",
  },
  "lookup-failed": {
    label: "Not checked",
    className: "badge-ghost",
    text: "The publisher's fingerprint couldn't be looked up, so this copy wasn't checked.",
  },
};

/** A badge whose meaning is reachable by hover, keyboard focus, touch (focus on tap) and screen readers. */
export const VerificationBadge = ({ state }: { state: Verification }) => {
  const { label, className, text } = COPY[state];
  return (
    <span className="tooltip tooltip-bottom before:max-w-xs before:text-left" data-tip={text} tabIndex={0}>
      <span className={`badge badge-sm ${className}`}>{label}</span>
      <span className="sr-only">. {text}</span>
    </span>
  );
};
