"use client";

import { api } from "@workspace/backend/convex/api";
import type { Id } from "@workspace/backend/convex/dataModel";
import { Button } from "@workspace/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@workspace/ui/components/dialog";
import { cn } from "@workspace/ui/lib/utils";
import { useMutation } from "convex/react";
import { CircleAlert, CircleCheck, QrCode, TriangleAlert } from "lucide-react";
import dynamic from "next/dynamic";
import { usePostHog } from "posthog-js/react";
import type * as React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

const QRScanner = dynamic(
	() => import("@/components/events/registration-scanner/qr-scanner"),
	{ ssr: false },
);

const FEEDBACK_DURATION_MS = 1200;

export type ScannerRegistration = {
	readonly _id: Id<"registrations">;
	readonly userName: string;
	readonly attendanceStatus?: "confirmed" | "late" | "no_show";
};

type ScanFeedback =
	| { kind: "success"; name: string }
	| { kind: "duplicate"; name: string }
	| { kind: "waitlist"; name: string }
	| { kind: "unknown" }
	| { kind: "error" };

export type QRScannerDialogProps = {
	readonly registered: readonly ScannerRegistration[];
	readonly waitlist: readonly ScannerRegistration[];
	readonly open?: boolean;
	readonly defaultOpen?: boolean;
	readonly onOpenChangeAction?: (open: boolean) => void;
	readonly title?: string;
	readonly description?: string;
	readonly trigger?: React.ReactNode;
	readonly contentClassName?: string;
	readonly showCloseButton?: boolean;
	/**
	 * Props applied to the default trigger Button when a custom `trigger` isn't provided.
	 */
	readonly triggerButtonProps?: React.ComponentProps<typeof Button>;
};

function ScanFeedbackOverlay({ feedback }: Readonly<{ feedback: ScanFeedback }>) {
	const { icon, message, name, tone } = describeFeedback(feedback);

	return (
		<div
			className={cn(
				"pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 text-center",
				tone,
			)}
		>
			{icon}
			<div className="px-4">
				{name ? (
					<p className="font-semibold text-2xl text-white drop-shadow-md">{name}</p>
				) : null}
				<p className="font-medium text-sm text-white drop-shadow-md">{message}</p>
			</div>
		</div>
	);
}

function describeFeedback(feedback: ScanFeedback) {
	switch (feedback.kind) {
		case "success":
			return {
				icon: <CircleCheck className="size-24 text-white drop-shadow-md" />,
				message: "Registrert som oppmøtt",
				name: feedback.name,
				tone: "bg-green-600/70",
			};
		case "duplicate":
			return {
				icon: <TriangleAlert className="size-24 text-white drop-shadow-md" />,
				message: "Allerede registrert",
				name: feedback.name,
				tone: "bg-amber-500/70",
			};
		case "waitlist":
			return {
				icon: <TriangleAlert className="size-24 text-white drop-shadow-md" />,
				message: "Står på venteliste og kan ikke registreres",
				name: feedback.name,
				tone: "bg-amber-500/70",
			};
		case "unknown":
			return {
				icon: <CircleAlert className="size-24 text-white drop-shadow-md" />,
				message: "Ukjent QR-kode for dette arrangementet",
				name: undefined,
				tone: "bg-red-600/70",
			};
		default:
			return {
				icon: <CircleAlert className="size-24 text-white drop-shadow-md" />,
				message: "Registreringen feilet",
				name: undefined,
				tone: "bg-red-600/70",
			};
	}
}

/**
 * A reusable dialog that wraps the QRScanner component.
 *
 * Every successful scan registers attendance right away, so the scanner can be
 * pointed at one attendee after another without any further interaction.
 *
 * Usage:
 * <QRScannerDialog registered={registered} waitlist={waitlist} />
 * or with a custom trigger:
 * <QRScannerDialog registered={registered} waitlist={waitlist} trigger={<Button>Åpne skanner</Button>} />
 */
export default function QRScannerDialog({
	registered,
	waitlist,
	open,
	defaultOpen,
	onOpenChangeAction,
	title = "Scan QR kode",
	description = "Bruk kameraet til å registrere oppmøte. Hver skanning registreres automatisk.",
	trigger,
	contentClassName,
	showCloseButton = true,
	triggerButtonProps,
}: Readonly<QRScannerDialogProps>) {
	const [feedback, setFeedback] = useState<ScanFeedback | null>(null);
	const feedbackTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

	const registeredById = useMemo(
		() => new Map(registered.map((registration) => [registration._id, registration])),
		[registered],
	);
	const waitlistById = useMemo(
		() => new Map(waitlist.map((registration) => [registration._id, registration])),
		[waitlist],
	);

	useEffect(
		() => () => {
			if (feedbackTimeout.current) clearTimeout(feedbackTimeout.current);
		},
		[],
	);

	const showFeedback = useCallback((next: ScanFeedback) => {
		if (feedbackTimeout.current) clearTimeout(feedbackTimeout.current);
		setFeedback(next);
		feedbackTimeout.current = setTimeout(
			() => setFeedback(null),
			FEEDBACK_DURATION_MS,
		);
	}, []);

	const postHog = usePostHog();

	const register = useMutation(api.events.registrations.mutations.updateAttendance);

	const handleDecoded = useCallback(
		(scanned: string) => {
			const registrationId = scanned as Id<"registrations">;

			const waiting = waitlistById.get(registrationId);
			if (waiting) {
				showFeedback({ kind: "waitlist", name: waiting.userName });
				return;
			}

			const registration = registeredById.get(registrationId);
			if (!registration) {
				showFeedback({ kind: "unknown" });
				return;
			}

			if (registration.attendanceStatus) {
				showFeedback({ kind: "duplicate", name: registration.userName });
				return;
			}

			showFeedback({ kind: "success", name: registration.userName });

			register({ id: registration._id, newStatus: "confirmed" })
				.then(() => {
					postHog.capture("bifrost-attendance_updated", {
						site: "bifrost",
						newStatus: "confirmed",
						registrationId,
					});
				})
				.catch((e) => {
					showFeedback({ kind: "error" });

					toast.error(
						`Kunne ikke registrere ${registration.userName}. Prøv igjen eller registrer manuelt.`,
						{
							description:
								"Hvis feilen vedvarer, gi beskjed til webansvarlig. Hendelsen er loggført.",
						},
					);

					postHog.captureException("bifrost-registration_by_qr_code_error", {
						site: "bifrost",
						registrationId,
						newStatus: "confirmed",
						error: e,
					});
				});
		},
		[postHog, register, registeredById, showFeedback, waitlistById],
	);

	return (
		<Dialog
			open={open}
			defaultOpen={defaultOpen}
			onOpenChange={onOpenChangeAction}
		>
			<DialogTrigger asChild>
				{trigger ?? (
					<Button {...triggerButtonProps} className="text-white">
						<QrCode className="size-4" /> Scan QR
					</Button>
				)}
			</DialogTrigger>
			<DialogContent
				className={cn(
					"mx-auto sm:max-w-md md:max-w-xl xl:w-auto",
					contentClassName,
				)}
				showCloseButton={showCloseButton}
			>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					{description ? (
						<DialogDescription>{description}</DialogDescription>
					) : null}
				</DialogHeader>
				<QRScanner onDecodedAction={handleDecoded}>
					{feedback ? <ScanFeedbackOverlay feedback={feedback} /> : null}
				</QRScanner>
			</DialogContent>
		</Dialog>
	);
}
