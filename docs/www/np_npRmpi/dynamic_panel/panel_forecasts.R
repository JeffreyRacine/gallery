## Forecast weekly Tropicana sales with np and compare four parametric benchmarks.
## Run source("panel_forecasts.R") beside the three data files; requires np and plm.

## Use log sales and log price, treating store as an unordered factor.
d <- read.csv("tropicana_store_weeks.csv.gz")
panel <- data.frame(i = factor(d$store), week = d$week,
                    y = d$logmove, x = log(d$price1))
panel <- panel[order(panel$i, panel$week), ]

## Match lags by store and calendar week; a missing week gives NA.
p <- plm::pdata.frame(panel, index = c("i", "week"))
panel$y1 <- as.numeric(lag(p$y, 1L))
panel$y2 <- as.numeric(lag(p$y, 2L))

## Omit h to select bandwidths, e.g. forecast_panel(159) for the last origin.
forecast_panel <- function(origin, h = NULL) {
  ## Match the benchmark sample; only the first sales lag enters the regression.
  train <- subset(panel, week <= origin & complete.cases(y, y1, y2, x))
  if (is.null(h)) {
    set.seed(20261208)
    fit <- np::npreg(y ~ y1 + x + i, data = train, regtype = "ll")
  } else {
    fit <- np::npreg(y ~ y1 + x + i, data = train, regtype = "ll",
                     bws = h, bandwidth.compute = FALSE)
  }

  ## Start each store's forecast with observed sales at the forecast origin.
  seed <- subset(panel, week == origin & complete.cases(y, y1))
  previous <- rep(NA_real_, nlevels(panel$i))
  previous[seed$i] <- seed$y
  targets <- seq.int(origin + 1L, 160L)
  out <- vector("list", length(targets))

  ## Use each prediction as next week's lag; a missing price breaks that store's path.
  for (t in targets) {
    next_week <- subset(panel, week == t)
    next_week$y1 <- previous[next_week$i]
    next_week <- subset(next_week, complete.cases(y1, x))
    pred <- as.numeric(predict(fit, newdata = next_week[c("y1", "x", "i")]))
    previous[] <- NA_real_
    previous[next_week$i] <- pred
    out[[t - origin]] <- data.frame(origin, week = t, i = next_week$i, LL = pred)
  }
  do.call(rbind, out)
}

## Refit at each forecast origin with its saved bandwidths.
bw <- read.csv("tropicana_bandwidths.csv")
paths <- lapply(seq_len(nrow(bw)), function(j) {
  h <- unlist(bw[j, c("y1", "x", "i")], use.names = FALSE)
  forecast_panel(bw$origin[j], h)
})
paths <- do.call(rbind, paths)

## Match forecasts by store, week, and origin before comparing errors.
saved <- read.csv("forecasts.csv.gz")
saved$i <- factor(saved$store, levels = levels(panel$i))
keys <- c("origin", "week", "i")
benchmarks <- c("OLS_store", "SUR_store", "AB", "AB_exogenous_price")
models <- c("LL", benchmarks)
stopifnot(!anyDuplicated(paths[keys]), !anyDuplicated(saved[keys]))
forecasts <- merge(paths, saved[c(keys, "actual", benchmarks)], by = keys, all = TRUE)
stopifnot(nrow(forecasts) == nrow(saved), all(complete.cases(forecasts)))

## Score all forecasts from the last w origins through week 160.
score_window <- function(w) {
  rows <- subset(forecasts, origin >= 160L - w)
  error <- sweep(as.matrix(rows[models]), 1, rows$actual, "-")
  data.frame(window = w, model = models, n = nrow(rows),
             RMSE = sqrt(colMeans(error^2)), MAE = colMeans(abs(error)))
}
scores <- do.call(rbind, lapply(c(4, 8, 12, 16), score_window))
print(scores, row.names = FALSE)
