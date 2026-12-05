import {
  animate,
  animateChild,
  group,
  query,
  style,
  transition,
  trigger
} from '@angular/animations';

/** Matches the `--ease-out` CSS token. */
export const EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';

/**
 * Route transition: the leaving page disappears instantly, the entering page
 * fades/slides up. Child animations (e.g. table rows) still run.
 */
export const routeTransition = trigger('routeTransition', [
  transition('* <=> *', [
    query(':leave', [style({ display: 'none' })], { optional: true }),
    query(':enter', [style({ opacity: 0, transform: 'translateY(8px)' })], { optional: true }),
    group([
      query(':enter', [animate(`260ms ${EASE_OUT}`, style({ opacity: 1, transform: 'none' }))], { optional: true }),
      query('@*', animateChild(), { optional: true })
    ])
  ])
]);

/**
 * Table row enter/leave. Pass `params: { delay }` to stagger the initial load;
 * later inserts use delay 0 so they appear immediately.
 */
export const tableRow = trigger('tableRow', [
  transition(
    ':enter',
    [
      style({ opacity: 0, transform: 'translateY(6px)' }),
      animate(`320ms {{delay}}ms ${EASE_OUT}`, style({ opacity: 1, transform: 'none' }))
    ],
    { params: { delay: 0 } }
  ),
  transition(':leave', [
    style({ opacity: 1 }),
    animate(`220ms ${EASE_OUT}`, style({ opacity: 0, transform: 'translateX(16px)' }))
  ])
]);

/** Cards (e.g. recorded steps) popping into a grid. Accepts `params: { delay }`. */
export const cardEnter = trigger('cardEnter', [
  transition(
    ':enter',
    [
      style({ opacity: 0, transform: 'translateY(10px) scale(0.97)' }),
      animate(`360ms {{delay}}ms ${EASE_OUT}`, style({ opacity: 1, transform: 'none' }))
    ],
    { params: { delay: 0 } }
  ),
  transition(':leave', [
    animate(`200ms ${EASE_OUT}`, style({ opacity: 0, transform: 'scale(0.96)' }))
  ])
]);

/** Height-collapsing panel (e.g. generated script). */
export const expandCollapse = trigger('expandCollapse', [
  transition(':enter', [
    style({ height: 0, opacity: 0, overflow: 'hidden' }),
    animate(`320ms ${EASE_OUT}`, style({ height: '*', opacity: 1 }))
  ]),
  transition(':leave', [
    style({ overflow: 'hidden' }),
    animate(`220ms ${EASE_OUT}`, style({ height: 0, opacity: 0 }))
  ])
]);

/** Fade/rise whenever the bound value changes (e.g. detail pane on selection). */
export const contentSwap = trigger('contentSwap', [
  transition('* => *', [
    style({ opacity: 0, transform: 'translateY(4px)' }),
    animate(`240ms ${EASE_OUT}`, style({ opacity: 1, transform: 'none' }))
  ])
]);

/** Simple fade + rise for single elements entering/leaving. */
export const fadeRise = trigger('fadeRise', [
  transition(':enter', [
    style({ opacity: 0, transform: 'translateY(4px)' }),
    animate(`240ms ${EASE_OUT}`, style({ opacity: 1, transform: 'none' }))
  ]),
  transition(':leave', [animate('140ms ease', style({ opacity: 0 }))])
]);
