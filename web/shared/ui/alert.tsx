// shadcn/ui's Alert, copied into the repository.
import type { ComponentProps } from "react";
import { cva } from "class-variance-authority";
import type { VariantProps } from "class-variance-authority";

import { cn } from "@/shared/lib/utils";

const alertVariants = cva("relative w-full rounded-lg border px-4 py-3 text-base", {
	variants: {
		variant: {
			default: "bg-card text-card-foreground",
			destructive: "border-destructive bg-card text-destructive font-semibold",
			solid: "border-destructive bg-destructive text-white font-semibold",
		},
	},
	defaultVariants: {
		variant: "default",
	},
});

function Alert({ className, variant, ...props }: ComponentProps<"p"> & VariantProps<typeof alertVariants>) {
	return <p data-slot="alert" className={cn(alertVariants({ variant }), className)} {...props} />;
}

export { Alert };
