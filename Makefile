COMPOSE = docker compose -f docker-compose.dev.yml

.DEFAULT_GOAL := help

help: ## Show available commands
	@grep -E '^[a-zA-Z_-]+:.*##' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*##"}; {printf "  \033[36m%-10s\033[0m %s\n", $$1, $$2}'

# Dev stack: server + Vite dev server (see docker-compose.dev.yml)

start: ## Start the dev stack (UI at localhost:8008, API at localhost:3000)
	$(COMPOSE) up -d

stop: ## Stop and remove the dev containers
	$(COMPOSE) down

restart: stop start ## Stop, then start

rebuild: ## Rebuild the images and recreate the containers
	$(COMPOSE) up --build --force-recreate -d

logs: ## Tail logs from all dev containers
	$(COMPOSE) logs -f

.PHONY: help start stop restart rebuild logs
