# Club Management Platform wiki

A management platform for PC gaming clubs and internet cafes, first for the Philippines.

## Progress

Last updated: 2027-01-02. Phase 1 is 97% done (222 of 230 checklist items) and its demo was approved on 2026-12-28. The whole build is roughly 16% done, counting the 11 phases as equal. They are not, and only Phases 1 and 2 are broken into tasks (Phase 2: 38 steps, 248 checklist items, 204 done), so treat that figure as a rough guide.

| Phase | Status |
| --- | --- |
| 0. Architecture review | Done |
| [1. Foundation](phase-01.md) | Demo approved, 97% |
| [2. Hosts and sessions](phase-02.md) | In progress, 82% |
| [3. Billing engine](phase-03.md) | Not started |
| [4. POS, shifts and cashless payments](phase-04.md) | Not started |
| [5. Manager Mobile v1](phase-05.md) | Not started |
| [6. Full client shell](phase-06.md) | Not started |
| [7. Deployment and variables](phase-07.md) | Not started |
| [8. Inventory, loyalty and gamification](phase-08.md) | Not started |
| [9. Tournaments](phase-09.md) | Not started |
| [10. Reports and go-live](phase-10.md) | Not started |
| [11. Cloud service](phase-11.md) | Not started |

## The apps

| App | Folder | Built with |
| --- | --- | --- |
| Server | `apps/server` | NestJS, PostgreSQL, Redis |
| Manager web | `apps/manager-web` | React, Vite |
| Manager Mobile | `apps/manager-mobile` | React Native, Expo |
| Client (gaming PC) | `apps/client-shell` | .NET 10, WPF |
| Companion (POS hardware) | `apps/companion` | .NET 10 |

## More detail

- [Product specification](../PRODUCT_SPEC.md)
- [Phase plan](../PLAN.md)
- [Architecture](../architecture/README.md)
- [Architecture decisions](../adr/)

## Keeping this wiki current

When a task is ticked in the phase plan, update that phase page and the progress above in the same commit. Percentages are ticked checklist items divided by all items. When a phase is planned, add its steps to its page. When it ends, record what was built, how to demo it and the date it was approved.
