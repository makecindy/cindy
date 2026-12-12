import {
  Copy,
  Eye,
  FolderOpen,
  MessageSquarePlus,
  Share as ShareIcon,
} from "lucide-react-native";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";

import {
  ContextSheet,
  ContextSheetGroup,
  ContextSheetRow,
} from "@/session/ContextSheet";
import {
  chatFileChipMenuRows,
  chatFileChipMenuTitle,
  type ChatFileChipMenuActionKey,
} from "@/session/chatFileChipMenuModel";
import type { ChatFilePathTarget } from "@/session/chatFilePathContext";
import { iconSize, iconStroke } from "@/theme/tokens";
import { useTheme } from "@/theme";

export interface ChatFileChipMenuSheetProps {
  target: ChatFilePathTarget | null;
  keyboardAvoidingBehavior: "height" | "padding" | undefined;
  onClose: () => void;
  shareBusy: boolean;
  onAction: (
    key: ChatFileChipMenuActionKey,
    target: ChatFilePathTarget,
  ) => void;
}

export function ChatFileChipMenuSheet({
  target,
  keyboardAvoidingBehavior,
  onClose,
  shareBusy,
  onAction,
}: ChatFileChipMenuSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const lastTargetRef = useRef<ChatFilePathTarget | null>(null);
  if (target) lastTargetRef.current = target;
  const renderTarget = target ?? lastTargetRef.current;
  if (!renderTarget) return null;
  const iconProps = {
    color: colors.textSecondary,
    size: iconSize.md,
    strokeWidth: iconStroke.regular,
  } as const;
  const iconOf = (key: ChatFileChipMenuActionKey) => {
    switch (key) {
      case "open":
        return renderTarget.kind === "directory" ? (
          <FolderOpen {...iconProps} />
        ) : (
          <Eye {...iconProps} />
        );
      case "revealInBrowser":
        return <FolderOpen {...iconProps} />;
      case "sendToSession":
        return <MessageSquarePlus {...iconProps} />;
      case "copyPath":
        return <Copy {...iconProps} />;
      case "share":
        return <ShareIcon {...iconProps} />;
    }
  };
  return (
    <ContextSheet
      keyboardAvoidingBehavior={keyboardAvoidingBehavior}
      onClose={onClose}
      testID="session.chipMenu"
      title={chatFileChipMenuTitle(renderTarget)}
      visible={target != null}
    >
      <ContextSheetGroup
        label={
          renderTarget.kind === "directory"
            ? t("composer.attachments.fileMenu.folder")
            : t("composer.attachments.fileMenu.file")
        }
      >
        {chatFileChipMenuRows(renderTarget, Platform.OS).map((row) => (
          <ContextSheetRow
            busy={row.key === "share" && shareBusy}
            icon={iconOf(row.key)}
            key={row.key}
            label={row.label}
            onPress={() => onAction(row.key, renderTarget)}
            testID={`session.chipMenu.${row.key}`}
          />
        ))}
      </ContextSheetGroup>
    </ContextSheet>
  );
}
