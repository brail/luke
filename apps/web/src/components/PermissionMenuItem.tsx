'use client';

import React from 'react';

import { cn } from '../lib/utils';

import { DropdownMenuItem } from './ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';

interface PermissionMenuItemProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuItem> {
  hasPermission: boolean;
  tooltip: string;
}

/**
 * `PermissionButton` for a dropdown menu item. Without the permission the item is `aria-disabled`,
 * not `disabled`: Radix skips a disabled item with the arrow keys and gives it no pointer events, so
 * nobody would reach the reason. It takes focus, shows `tooltip`, and choosing it does nothing (the
 * WAI-ARIA menu pattern: disabled items are focusable but cannot be activated).
 *
 * @param hasPermission - Whether the user holds the permission, a boolean such as
 *   `can('resource:action')` from `usePermission` — not the `can` function itself.
 * @param tooltip - Message shown when `hasPermission` is false.
 */
export function PermissionMenuItem({ hasPermission, tooltip, className, ...props }: PermissionMenuItemProps) {
  if (hasPermission) return <DropdownMenuItem className={className} {...props} />;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <DropdownMenuItem
          className={cn('opacity-50 cursor-not-allowed', className)}
          aria-disabled
          onSelect={event => event.preventDefault()}
        >
          {props.children}
        </DropdownMenuItem>
      </TooltipTrigger>
      <TooltipContent side="left">{tooltip}</TooltipContent>
    </Tooltip>
  );
}
