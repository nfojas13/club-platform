# 0015 - One organization per deployment

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
The spec describes a server in the club that can host several branches. It also mentions a licence screen,
which might mean selling to other clubs (Q3).

## Decision
Each deployment and database serves one organization with one or more branches. Branch data carries
`branch_id`. There is no organization column on every table. Another business gets its own deployment.

## Alternatives
- **Multi-tenant cloud service**: easier to sell and update, but the club stops when the internet does,
  and one mistake can expose another business's data.
- **One server per branch with synchronization**: survives internet loss, but shared deposits across
  branches become a difficult consistency problem.

## Consequences
- Simple and private, but many clubs means many deployments to update.
- Remote branches depend on their connection to the server.
- Changing this later is expensive, so Q3 needs an answer before P1-08.
