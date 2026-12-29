from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="REELIQ_", env_file=".env", extra="ignore")

    database_url: str = "postgresql://reeliq:reeliq@localhost:5432/reeliq"
    ebay_client_id: str = ""
    ebay_client_secret: str = ""


settings = Settings()
