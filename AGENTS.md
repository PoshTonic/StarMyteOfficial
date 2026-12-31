# Project decisions

- Test database permissions with PGlite executing the actual migration against representative pre-change policies; this checks PostgreSQL enforcement rather than a duplicated client-side predicate.