import type { LucideIcon } from "lucide-react";
import { Button } from "./Button";

type EmptyStateProps = {
  icon: LucideIcon;
  message: string;
  action: string;
  onAction: () => void;
};

export function EmptyState({ icon: Icon, message, action, onAction }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <Icon size={26} strokeWidth={1.6} aria-hidden="true" />
      <p>{message}</p>
      <Button variant="secondary" size="sm" onClick={onAction}>{action}</Button>
    </div>
  );
}
