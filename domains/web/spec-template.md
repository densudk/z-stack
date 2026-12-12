# <System or feature> functional spec

What each screen shows and does, and how screens connect. Layout is open. Routes are suggestions.
`(new)` marks additions; original screens cited as `was N`.

## 1. Global rules

- **Source of truth.** Server owns state, prices, availability. Client renders, never decides.
- **Proof.** A client-visible event is not proof of completion; only server verification is.
- **Never.** <invariant that must always hold>.
- **Errors.** Distinct errors map to distinct next actions; a transport failure is not a business rejection.
- **Modes.** <demo | sandbox | live>.

## 2. Page flow

```mermaid
flowchart TD
    subgraph <Role>
        S1["S1 <screen>"]
        S2{"S2 <state>"}
    end
    S1 -->|action| S2
    S2 -->|condition| S3
```

## 3. Screens

### S1 <name> — who: <role>, when: <state>

- Shows: <content>
- Does: <actions>
- Transitions: <target screens + conditions>

## 4. Out of scope

- <exclusions>
