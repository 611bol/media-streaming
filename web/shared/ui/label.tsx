// shadcn/ui's Label, copied into the repository, on a plain <label> rather
// than @radix-ui/react-label: a native label already does what this page needs.
import type { ComponentProps } from "react";

import { cn } from "@/shared/lib/utils";

function Label({ className, ...props }: ComponentProps<"label">) {
	return (
		<label
			data-slot="label"
			className={cn("mb-1.5 flex items-center gap-2 text-sm font-semibold leading-none select-none", className)}
			{...props}
		/>
	);
}

export { Label };
