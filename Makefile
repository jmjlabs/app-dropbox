.PHONY: install build test lint typecheck dev serve-pages clean

install:
	bun install

build:
	bun run build

test:
	bun test

lint:
	bun run lint

typecheck:
	bun run typecheck

dev: build
	bun run src/index.ts

serve-pages: build
	bunx serve dist/site

clean:
	rm -rf dist data
