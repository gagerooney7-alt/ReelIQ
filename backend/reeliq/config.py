from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="REELIQ_", env_file=".env", extra="ignore")

    database_url: str = "postgresql://reeliq:reeliq@localhost:5432/reeliq"
    ebay_client_id: str = ""
    ebay_client_secret: str = ""
    # Letting people link their own eBay account also needs these two.
    ebay_redirect_name: str = ""  # the "RuName" from the eBay developer site
    secret_key: str = ""          # any long random text; encrypts linked accounts in the database
    ebay_api_url: str = "https://api.ebay.com"    # https://api.sandbox.ebay.com to practise
    ebay_auth_url: str = "https://auth.ebay.com"  # https://auth.sandbox.ebay.com to practise
    pricecharting_token: str = ""  # graded prices, and sports cards; from a paid PriceCharting subscription


settings = Settings()
