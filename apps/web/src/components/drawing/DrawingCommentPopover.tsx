import { part, plural, T, useGT } from "gt-react";
import { useState } from "react";

import { isCommentSubmitShortcut } from "~/components/diffs/commentSubmitShortcut";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";

export function DrawingCommentPopover(props: {
  readonly shapeCount: number;
  readonly onSubmit: (comment: string) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [comment, setComment] = useState("");
  const count = props.shapeCount;
  const label = gt`${plural(
    { count },
    { one: part`Comment on ${{ count }} shape`, other: part`Comment on ${{ count }} shapes` },
  )}`;
  const submit = () => {
    if (comment.trim()) props.onSubmit(comment.trim());
  };

  return (
    <div
      // The chat's Escape would stop a running agent. A click on the label or padding focuses the
      // box, so Escape still lands here.
      tabIndex={-1}
      className="flex flex-col gap-1.5 rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-lg/5 outline-none"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        props.onCancel();
      }}
    >
      <p className="px-0.5 text-xs text-muted-foreground">{label}</p>
      <Textarea
        size="sm"
        autoFocus
        value={comment}
        aria-label={label}
        placeholder={gt`Add a comment…`}
        onChange={(event) => setComment(event.currentTarget.value)}
        onKeyDown={(event) => {
          // An IME's Escape ends the composition; it must not cancel the comment or reach the app.
          if (event.nativeEvent.isComposing || event.keyCode === 229) {
            event.stopPropagation();
            return;
          }
          if (isCommentSubmitShortcut(event, comment, false)) {
            event.preventDefault();
            submit();
          }
        }}
      />
      <div className="flex justify-end gap-1">
        <Button variant="ghost-muted" size="xs" onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={!comment.trim()} onClick={submit}>
          <T>Add to chat</T>
        </Button>
      </div>
    </div>
  );
}
